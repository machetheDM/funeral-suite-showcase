-- Stock on hand comes from its movements, and from nothing else.
--
-- Until now the application wrote StockItem."quantityOnHand" and a
-- StockMovement row side by side, and trusted itself to keep the two
-- agreeing. Nothing stopped a figure being typed over, a movement being
-- edited after the fact, or two Saturday funerals each reading "1 tent left"
-- and both taking it. The count is the stock list's to read; the ledger is
-- the truth, and now the database is what moves the count:
--
--   * a movement, once written, is never changed or removed by the
--     application, and adding one moves the count in the same statement;
--   * the count cannot be written any other way, and a new item starts at
--     nothing, with an OPENING movement for whatever is already there;
--   * taking more than is on hand is refused at the moment of writing, with
--     the item's row locked, so the second of two funerals waits for the
--     first and then reads what is really left.
--
-- Same rule as money: the events are recorded, the figure is derived.

-- 1. Items that were counted before movements existed (20260928160000) hold
--    a figure no movement explains. Each gets the OPENING row it would have
--    had, so the ledger accounts for every count. A count lower than its
--    movements means something took stock without saying so; that is not
--    for a migration to paper over, so it stops here and says which.
DO $$
DECLARE
  short_count integer;
BEGIN
  SELECT count(*) INTO short_count
  FROM "StockItem" s
  WHERE s."quantityOnHand" < COALESCE((
    SELECT sum(CASE WHEN m."kind" = 'ISSUED' THEN -m."quantity" ELSE m."quantity" END)
    FROM "StockMovement" m WHERE m."stockItemId" = s."id"
  ), 0);
  IF short_count > 0 THEN
    RAISE EXCEPTION '% stock item(s) hold less than their movements add up to. Reconcile them by hand before this migration.', short_count;
  END IF;
END $$;

INSERT INTO "StockMovement" ("id", "tenantId", "stockItemId", "kind", "quantity", "notes")
SELECT gen_random_uuid(), s."tenantId", s."id", 'OPENING', s."quantityOnHand" - moved.total,
       'The count already on hand when stock moved to its ledger.'
FROM "StockItem" s
CROSS JOIN LATERAL (
  SELECT COALESCE(sum(CASE WHEN m."kind" = 'ISSUED' THEN -m."quantity" ELSE m."quantity" END), 0) AS total
  FROM "StockMovement" m WHERE m."stockItemId" = s."id"
) moved
WHERE s."quantityOnHand" > moved.total;

-- 2. Never below nothing, whatever writes it.
ALTER TABLE "StockItem"
  ADD CONSTRAINT "StockItem_quantity_not_negative" CHECK ("quantityOnHand" >= 0);

-- 3. A movement moves the count. Runs as whoever wrote the movement, so
--    row-level security still holds it to the one parlour.
CREATE FUNCTION app_stock_movement_applies() RETURNS trigger
  LANGUAGE plpgsql
AS $$
DECLARE
  item record;
  change numeric(10, 1);
BEGIN
  change := CASE WHEN NEW."kind" = 'ISSUED' THEN -NEW."quantity" ELSE NEW."quantity" END;
  -- FOR UPDATE: two lines drawing the last tent queue here, and the second
  -- reads the count the first one left.
  SELECT "name", "unit", "quantityOnHand" INTO item
  FROM "StockItem"
  WHERE "id" = NEW."stockItemId" AND "tenantId" = NEW."tenantId"
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'A stock movement names an item of its own parlour.';
  END IF;
  IF item."quantityOnHand" + change < 0 THEN
    RAISE EXCEPTION 'Not enough % on hand (% %).', item."name", item."quantityOnHand", item."unit";
  END IF;
  UPDATE "StockItem" SET "quantityOnHand" = item."quantityOnHand" + change
  WHERE "id" = NEW."stockItemId" AND "tenantId" = NEW."tenantId";
  RETURN NULL;
END;
$$;

CREATE TRIGGER "StockMovement_applies"
  AFTER INSERT ON "StockMovement"
  FOR EACH ROW EXECUTE FUNCTION app_stock_movement_applies();

-- 4. The count moves only from inside that trigger. pg_trigger_depth() is 1
--    for a statement somebody sent and 2 for the UPDATE the movement trigger
--    sends, so only the second gets through.
CREATE FUNCTION app_stock_count_guard() RETURNS trigger
  LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW."quantityOnHand" <> 0 THEN
      RAISE EXCEPTION 'A stock item starts at nothing. What is already there is an OPENING movement.';
    END IF;
  ELSIF NEW."quantityOnHand" IS DISTINCT FROM OLD."quantityOnHand" AND pg_trigger_depth() < 2 THEN
    RAISE EXCEPTION 'The count on hand moves only with a stock movement.';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "StockItem_count_guard"
  BEFORE INSERT OR UPDATE ON "StockItem"
  FOR EACH ROW EXECUTE FUNCTION app_stock_count_guard();

-- 5. What moved is never rewritten or taken back by the application. A
--    mistake is put right with another movement, so the record says both.
REVOKE UPDATE, DELETE ON "StockMovement" FROM app_user;
