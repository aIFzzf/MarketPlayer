import { EquityArchive } from '../../services/research/equities';
import { labParams, runLab } from '../../services/research/lab';
import { ResearchWarehouse, validDay } from '../../services/research/warehouse';
import { Router } from 'express';
import { macroHistory, macroIds } from '../../services/market-data/macro';
import { treasuryHistory } from '../../services/market-data/treasury';

// Mount after the host application's authentication middleware.
const router = Router();
router.get('/macro/:id', async (req, res) => {
  const id = String(req.params.id);
  if (!macroIds.includes(id)) {
    res.status(400).json({ error: '未知宏观指标' });
    return;
  }
  try { res.json(await macroHistory(id)); }
  catch { res.status(503).json({ error: '指标数据暂不可用' }); }
});
router.get('/treasury', async (_req, res) => {
  const history = await treasuryHistory().catch(() => null);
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
export default router;
