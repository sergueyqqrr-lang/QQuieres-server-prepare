const cron = require('node-cron');
const db = require('./db');
const { publishPost } = require('./routes/posts');

function startScheduler() {
  // Corre cada minuto
  cron.schedule('* * * * *', async () => {
    const now = new Date().toISOString();
    const due = await db.prepare(
      `SELECT * FROM posts WHERE status = 'pending' AND scheduled_at <= ?`
    ).all(now);

    for (const post of due) {
      await db.prepare('UPDATE posts SET status = ? WHERE id = ?').run('publishing', post.id);
      try {
        const result = await publishPost(post);
        if (result.status === 'pending') {
          // Solo destinos manuales: no marcar como publicada
          await db.prepare('UPDATE posts SET status = ? WHERE id = ?').run('pending', post.id);
          console.log(`[scheduler] Publicación #${post.id} solo manual — sigue pendiente.`);
        } else {
          console.log(`[scheduler] Publicación #${post.id} → ${result.status}`);
        }
      } catch (err) {
        await db.prepare('UPDATE posts SET status = ?, result = ? WHERE id = ?')
          .run('failed', JSON.stringify({ error: err.message }), post.id);
        console.error(`[scheduler] Error en publicación #${post.id}:`, err.message);
      }
    }
  });
  console.log('[scheduler] Activo — revisando publicaciones pendientes cada minuto.');
}

module.exports = { startScheduler };
