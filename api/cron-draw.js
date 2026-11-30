const { r, drawCadence, drawInterval, nextDraw, roundId, dueAt, isDrawRound, draw, guard } = require('./_lib/core');

// A Testnet Preview scheduler calls this at 20:00 UTC daily. Production keeps its weekly schedule.
module.exports = guard(async (req, res) => {
  const s = process.env.CRON_SECRET;
  if (!s || req.headers.authorization !== 'Bearer ' + s) return res.status(401).json({ error: 'Unauthorized' });
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed.' });
  const now = new Date();
  const cadence = drawCadence();
  const rounds = new Set(await r('SMEMBERS', 'rounds:open'));
  if (cadence === 'daily') {
    const following = nextDraw(now, cadence);
    const previous = roundId(new Date(following.getTime() - drawInterval(cadence)), cadence);
    if (await r('EXISTS', 'seed:' + previous)) rounds.add(previous);
  }
  const due = [...rounds].filter((id) => isDrawRound(id, cadence) && dueAt(id) <= now.getTime())
    .sort((a, b) => dueAt(a) - dueAt(b));
  const drawn = [], failed = [];
  for (const id of due) {
    try {
      if (await draw(id)) drawn.push(id);
    } catch (error) {
      console.error('Draw failed for ' + id + '.', error.message);
      failed.push(id);
    }
  }
  if (failed.length) return res.status(500).json({ drawn, failed });
  res.json({ drawn });
});
