import { performance, samples } from '../../services/research/performance';
import { z } from 'zod';
import { committeeInput, convene, history, review } from '../../services/research/committee';
import { EquityArchive } from '../../services/research/equities';
import { labParams, runLab } from '../../services/research/lab';
import { ResearchWarehouse, validDay } from '../../services/research/warehouse';
import { Router } from 'express';
import { macroHistory, macroIds } from '../../services/market-data/macro';
import { getMacroLeiOverview } from '../../services/market-data/macro-lei';
import { treasuryHistory } from '../../services/market-data/treasury';

// Mount after the host application's authentication middleware.
const router = Router();
router.get('/macro/lei', async (req, res) => {
  const forceRefresh = req.query.refresh === '1' || req.query.refresh === 'true';
  try {
    res.json(await getMacroLeiOverview(forceRefresh));
  } catch {
    res.status(503).json({ error: '宏观领先指标暂不可用' });
  }
});
router.post('/macro/timeline/push', async (req, res) => {
  const userId = (res.locals as { auth?: { userId?: string } }).auth?.userId;
  if (!userId) {
    res.status(401).json({ error: 'Authentication required' });
    return;
  }
  try {
    const lookaheadDays = Math.min(30, Math.max(3, Number(req.body?.lookaheadDays) || 10));
    const { runWeeklyEventsPush } = await import('../../services/scheduler/weekly-events');
    const result = await runWeeklyEventsPush({ userId, lookaheadDays });
    res.json({ ok: true, ...result });
  } catch {
    res.status(503).json({ error: '下周大事推送失败，请稍后重试' });
  }
});
router.get('/macro/:id', async (req, res) => {
  const id = String(req.params.id);
  if (!macroIds.includes(id)) {
    res.status(400).json({ error: '未知宏观指标' });
    return;
  }
  const forceRefresh = req.query.refresh === '1' || req.query.refresh === 'true';
  try { res.json(await macroHistory(id, forceRefresh)); }
  catch { res.status(503).json({ error: '指标数据暂不可用' }); }
});
router.get('/treasury', async (req, res) => {
  const forceRefresh = req.query.refresh === '1' || req.query.refresh === 'true';
  const history = await treasuryHistory(forceRefresh).catch(() => null);
  if (!history?.rows.length) {
    res.status(503).json({ error: '美国财政部数据暂不可用' });
    return;
  }
  res.json(history);
});
const warehouse = new ResearchWarehouse();
router.get('/research', async (req, res) => {
  const { asOf, from, to } = req.query;
  if ((asOf !== undefined && (typeof asOf !== 'string' || !/^\d{1,13}$/.test(asOf))) ||
      (from !== undefined && (typeof from !== 'string' || !validDay(from))) ||
      (to !== undefined && (typeof to !== 'string' || !validDay(to))) ||
      (from && to && from > to)) {
    res.status(400).json({ error: '无效的版本时间或日期范围' });
    return;
  }
  try {
    res.set('Cache-Control', 'no-store').json(await warehouse.read(
      asOf === undefined ? undefined : Number(asOf), from, to));
  } catch { res.status(503).json({ error: '无法读取研究库，请检查数据目录及 DuckDB 安装' }); }
});
router.post('/research/sync', async (_req, res) => {
  try {
    const result = await warehouse.sync();
    res.status(result.failed.length === macroIds.length ? 503 : 200)
      .json({ ...result, ...(result.failed.length === macroIds.length ? { error: '全部数据源暂不可用，已保留历史版本' } : {}) });
  } catch { res.status(503).json({ error: '同步失败，请检查研究库目录权限及 DuckDB 安装' }); }
});
const equities = new EquityArchive();
let running = 0;
router.post('/research/backtest', async (req, res) => {
  const input = labParams.safeParse(req.body);
  if (!input.success) { res.status(400).json({ error: '请核对市场、代码、日期、成本及均线周期（快线小于慢线）' }); return; }
  if (running >= 3) { res.status(429).json({ error: '研究任务繁忙，请稍后重试' }); return; }
  running++;
  try { res.set('Cache-Control', 'no-store').json(await runLab(input.data, warehouse, equities)); }
  catch (error) {
    if (error instanceof RangeError) res.status(422).json({ error: error.message });
    else if ((error as NodeJS.ErrnoException).code === 'ENOENT') res.status(503).json({ error: '请检查 Python 3 和研究文件是否安装' });
    else res.status(503).json({ error: '回测失败，请检查标的、复权日线来源或研究库。未使用模拟数据替代。' });
  } finally { running--; }
});
router.get('/research/committee/performance', async (_req, res) => {
  try { res.set('Cache-Control', 'no-store').json(performance(await samples(res.locals.auth.userId))); }
  catch { res.status(503).json({ error: '无法读取研究绩效' }); }
});
router.get('/research/committee', async (_req, res) => {
  try { res.set('Cache-Control', 'no-store').json(await history(res.locals.auth.userId)); }
  catch { res.status(503).json({ error: '无法读取研究历史，请检查数据库迁移 022' }); }
});
router.post('/research/committee', async (req, res) => {
  const input = committeeInput.safeParse(req.body);
  if (!input.success) { res.status(400).json({ error: '请核对市场和股票代码' }); return; }
  if (running >= 3) { res.status(429).json({ error: '研究任务繁忙，请稍后重试' }); return; }
  running++;
  try { res.set('Cache-Control', 'no-store').json(await convene(res.locals.auth.userId, input.data, warehouse, equities)); }
  catch { res.status(503).json({ error: '报告生成失败，请检查有效日线、Python 或数据库迁移 022' }); }
  finally { running--; }
});
router.post('/research/committee/:id/review', async (req, res) => {
  const id = z.string().uuid().safeParse(req.params.id);
  if (!id.success) { res.status(400).json({ error: '报告编号无效' }); return; }
  if (running >= 3) { res.status(429).json({ error: '研究任务繁忙，请稍后重试' }); return; }
  running++;
  try {
    const row = await review(res.locals.auth.userId, id.data, equities);
    if (!row) res.status(404).json({ error: '未找到报告' });
    else res.set('Cache-Control', 'no-store').json(row);
  } catch (error) {
    if (error instanceof RangeError) res.status(422).json({ error: error.message });
    else res.status(503).json({ error: '无法更新复盘，请检查日线来源与数据库' });
  } finally { running--; }
});
export default router;
