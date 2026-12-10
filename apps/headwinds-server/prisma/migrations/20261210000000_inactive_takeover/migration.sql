-- Inactive-airline takeover: when the owner last opened the world, and when
-- the current owner took the airline over. Existing rows start "active now",
-- so nothing becomes claimable until 20 days after this ships.
-- Hand-authored offline; applied in production by `prisma migrate deploy`
-- (Railway pre-deploy).

ALTER TABLE "Airline" ADD COLUMN "lastActiveAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;
ALTER TABLE "Airline" ADD COLUMN "ownerSince" TIMESTAMP(3);
