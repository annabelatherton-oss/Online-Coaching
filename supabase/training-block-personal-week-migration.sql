-- Fixes a real bug: the check-in page judges a training block "complete" by comparing the
-- client's overall check-in/meal-plan week count (deliveryPersonalWeek) against the block's own
-- length — not against anything that resets when a new block is assigned. So the moment a coach
-- assigns a fresh block to a client who's already many weeks into their coaching, that brand-new
-- block (which hasn't even started yet) is immediately flagged "complete" again, since the
-- client's overall week count is already past the new block's own length.
--
-- Fix: remember what the client's overall week count was at the moment a block was assigned, so
-- the block's own progress can be measured relative to that baseline instead of the raw total.

alter table client_training_assignments
  add column if not exists start_personal_week integer;
