/**
 * 2026-12-03: 11,912 prod accounts are stored without a `role`. Their cookie-session token was signed
 * without one and every authenticated call answered 401 « Invalid token payload structure » (the
 * consent window could not be saved). Asserts the signers default it to `user` and that a token
 * issued before the fix is read as a member, while an unknown role is still refused.
 *
 *   npx ts-node --transpile-only src/scripts/check-session-role.ts
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'check-secret-0123456789';
import jwt from 'jsonwebtoken';
const base = '..';
(async () => {
  const { signToken, verifyToken } = await import(base + '/utils/jwt');
  const { sessionRole } = await import(base + '/services/member-session.service');
  const { authenticate } = await import(base + '/api/middleware/auth.middleware');
  const config = (await import(base + '/config')).default as any;
  let ok = 0, bad = 0; const t = (c: boolean, m: string) => { c ? ok++ : bad++; console.log(c ? 'ok  ' : 'FAIL', m); };
  const d: any = verifyToken(signToken({ userId: 'u1', id: 'u1', email: 'a@b.c' }));
  t(d.role === 'user', 'signToken without role signs role user');
  const d2: any = verifyToken(signToken({ userId: 'u1', id: 'u1', email: 'a@b.c', role: 'admin' }));
  t(d2.role === 'admin', 'signToken keeps an existing role');
  t(sessionRole(undefined) === 'user' && sessionRole(null) === 'user' && sessionRole('staff') === 'staff', 'sessionRole defaults only a missing role');
  const old = jwt.sign({ userId: '6e2e00000000000000000a99', id: '6e2e00000000000000000a99', email: 'a@b.c', sid: 's', typ: 'cookie' }, config.jwt.secret, { expiresIn: 600 });
  const req: any = { headers: { authorization: 'Bearer ' + old } };
  let status = 0, nexted = false;
  const res: any = { status(s: number) { status = s; return this; }, json() { return this; } };
  await authenticate(req, res, () => { nexted = true; });
  t(nexted && status === 0 && req.user?.role === 'user', `role-less token accepted as user (status ${status})`);
  const forged = jwt.sign({ userId: 'x', role: 'superroot' }, config.jwt.secret);
  const req2: any = { headers: { authorization: 'Bearer ' + forged } }; let s2 = 0, n2 = false;
  await authenticate(req2, { status(s: number) { s2 = s; return this; }, json() { return this; } } as any, () => { n2 = true; });
  t(!n2 && s2 === 401, 'an unknown role is still refused');
  console.log(`${ok} ok, ${bad} failed`); process.exit(bad ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
