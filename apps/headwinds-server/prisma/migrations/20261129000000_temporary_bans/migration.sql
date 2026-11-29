-- Temporary bans: an admin can suspend an account until a set time instead of
-- banning it for good. Null = permanent (every existing ban stays permanent).
-- Hand-authored offline; applied in production by `prisma migrate deploy`
-- (Railway pre-deploy).

ALTER TABLE "Account" ADD COLUMN "bannedUntil" TIMESTAMP(3);
