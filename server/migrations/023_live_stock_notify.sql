-- Live stock dashboard: announce committed stock changes to listening API processes.
-- pg_notify is transactional: listeners only hear about changes after COMMIT, never about rolled-back work.
CREATE FUNCTION notify_stock_movement() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 PERFORM pg_notify('stock_live',json_build_object('branch_id',NEW.branch_id,'batch_id',NEW.batch_id,'kind','movement','type',NEW.type,'quantity',NEW.quantity_base)::text);
 RETURN NULL;
END $$;
CREATE TRIGGER stock_live_movement AFTER INSERT ON movements FOR EACH ROW EXECUTE FUNCTION notify_stock_movement();

CREATE FUNCTION notify_batch_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='INSERT' OR NEW.quantity IS DISTINCT FROM OLD.quantity OR NEW.status IS DISTINCT FROM OLD.status THEN
  PERFORM pg_notify('stock_live',json_build_object('branch_id',NEW.branch_id,'batch_id',NEW.id,'kind','batch','status',NEW.status)::text);
 END IF;
 RETURN NULL;
END $$;
CREATE TRIGGER stock_live_batch AFTER INSERT OR UPDATE OF quantity,status ON batches FOR EACH ROW EXECUTE FUNCTION notify_batch_change();
