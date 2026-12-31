import { expect, it } from 'vitest';
import { open } from './open-gateway.js';

const oldSource = { logicalDeviceId: 11, pointName: '设定' };
const newSource = { logicalDeviceId: 22, pointName: '目标', sourceType: 'memoryVariable' };
const args = { from: '2026-12-30 10:00:00', to: '2026-12-30 10:30:00', maxTimeDifferenceSeconds: 5, tolerance: 0.5,
  pairs: [{ oldSource, newSource }, { oldSource, newSource: { ...newSource, pointName: '未采集' } }] };
const batch = (id: number, second: number, value: unknown) => ({
  id, collectedAt: '2026-12-30 10:00:' + String(second).padStart(2, '0'), values: { 设定: value },
  variableValues: { 目标: value }, variableComputedAtUtc: { 目标: '2026-12-30T02:00:' + String(second).padStart(2, '0') + 'Z' },
  errors: {}, variableErrors: {},
});

it('优先使用批次和变量实际时间，沿用值不重复配对，范围外和缺计算时间单列', async () => {
  const { call } = await open(url => {
    if (url.searchParams.get('logicalDeviceId') === '11') return { totalElements: 1, items: [
      { ...batch(1, 1, 1), collectedAtUtc: '2026-12-30T02:00:01.500Z' },
    ] };
    const items = ['2026-12-30T02:00:01.500Z', '2026-12-30T02:00:01.500Z', '2026-12-30T01:55:00Z', undefined]
      .map((time, i) => ({ ...batch(i + 1, i + 1, 1), variableComputedAtUtc: { 目标: time } }));
    return { items, totalElements: items.length };
  });
  const report = await call('compare_history', { ...args, maxTimeDifferenceSeconds: 0 });
  expect(report.items[0]).toMatchObject({ paired: 1, newSamples: 1, newInvalid: 3, newUnpaired: 0, agreementRate: 100 });
});

it('跨页一对一配对，按有效配对计算一致率，错误与未覆盖样本单列，空窗口不计算比率', async () => {
  const { call, requests } = await open(url => {
    const page = Number(url.searchParams.get('page'));
    const old = url.searchParams.get('logicalDeviceId') === '11';
    const rows = old ? [batch(1, 1, 20), batch(2, 10, 21), batch(3, 20, 23), batch(4, 22, 24)] :
      [batch(5, 6, 20.5), { ...batch(6, 10, 21), variableErrors: { 目标: { code: 'BAD' } } }, batch(7, 21, 25), batch(8, 56, 25)];
    return { items: rows.slice((page - 1) * 2, page * 2), totalElements: rows.length, page };
  }, undefined, 'readOnly');
  const report = await call('compare_history', args);
  expect(report.items[0]).toMatchObject({ oldSamples: 4, newSamples: 3, oldUnpaired: 2, newUnpaired: 1,
    oldInvalid: 0, newInvalid: 1, paired: 2, matched: 1, agreementRate: 50, maxDeviation: 2 });
  expect(report.items[0].anomalyPeriods).toContainEqual(expect.objectContaining({ reason: 'deviation', from: '2026-12-30 10:00:20' }));
  expect(report.items[1]).toMatchObject({ newSamples: 0, paired: 0, agreementRate: null, maxDeviation: null, oldUnpaired: 4 });
  expect(requests()).toHaveLength(4);
  expect(requests()[0]?.search).toContain('fromUtc=2026-12-30T02%3A00%3A00.000Z');
});

it('布尔值和字符串精确比较，重复页不输出可信比率', async () => {
  const setup = await open(url => ({ items: [batch(1, 10, url.searchParams.get('logicalDeviceId') === '11' ? true : 'true')], totalElements: 1 }));
  const report = await setup.call('compare_history', args);
  expect(report.items[0]).toMatchObject({ paired: 1, matched: 0, agreementRate: 0, maxDeviation: null });
  const bad = await open(() => ({ items: [batch(1, 2, 1)], totalElements: 2 }));
  expect((await bad.call('compare_history', args, true)).error).toContain('不完整');
});
