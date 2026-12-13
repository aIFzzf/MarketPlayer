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
export default router;
