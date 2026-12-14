-- WI-06: the attempt number last marked as about to reach the gateway, written after the connection gate
-- grants a slot and before any byte is sent. The sweeper writes ambiguous_resend only when the recovered
-- attempt was marked (wire_attempt = attempts); an attempt that never left the gate is resent unambiguously.
ALTER TABLE deliveries ADD COLUMN wire_attempt int;
-- Attempts in flight when this runs were sent by code that wrote no mark and may have reached the gateway. Mark
-- them, so their recovery still counts as ambiguous_resend: the count may over-state, never under-state.
UPDATE deliveries SET wire_attempt = attempts WHERE status = 'in_flight';
