-- ============================================================================
-- Keep clients off the WebSocket relay channel
--
-- On Vercel, notification frames for the /v1/ws/notifications socket travel
-- between server instances over a private Supabase Realtime broadcast channel,
-- `domicoop:ws-relay` (src/realtime/socketHub.ts). Every member's frames pass
-- through it, so it must be readable and writable by the server alone:
--
--   - read: a client on the channel would see every member's notifications
--   - write: a client could push forged frames to any member or to admins
--
-- The server uses the service-role key, which bypasses RLS, and private
-- channels deny anon/authenticated unless a policy on realtime.messages lets
-- them in. No such policy exists today, so these two are defence in depth.
-- They are RESTRICTIVE, so a broad permissive policy added later for some
-- other realtime feature can't open this topic by accident. Other topics are
-- unaffected.
-- ============================================================================

DROP POLICY IF EXISTS "ws relay is server-only (read)" ON realtime.messages;
CREATE POLICY "ws relay is server-only (read)"
  ON realtime.messages
  AS RESTRICTIVE
  FOR SELECT
  TO anon, authenticated
  USING (realtime.topic() IS DISTINCT FROM 'domicoop:ws-relay');

DROP POLICY IF EXISTS "ws relay is server-only (write)" ON realtime.messages;
CREATE POLICY "ws relay is server-only (write)"
  ON realtime.messages
  AS RESTRICTIVE
  FOR INSERT
  TO anon, authenticated
  WITH CHECK (realtime.topic() IS DISTINCT FROM 'domicoop:ws-relay');
