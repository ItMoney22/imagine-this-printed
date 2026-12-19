-- The room / wall shot (Metal Art Studio, "See it in your space") is 10 ITC, was 5.
-- David approved the credit price table 2026-12-19 (Watchtower 029fb6f3, option A: "room shots start costing 10
-- credits on ITP"). It costs us $0.026 a shot: 62% kept at the deepest pack (10,000 ITC for $70).
--
-- Writes one row of imagination_pricing: no wallet, no ledger row, no order. The page shows this row's price before the
-- press and the API charges it, so both move together. It only ever raises: a price an admin has set higher stays, and
-- a second run changes nothing.
--
-- Rollback:
--   update public.imagination_pricing set base_cost = 5, current_cost = 5 where feature_key = 'room_mockup';

update public.imagination_pricing
set base_cost = greatest(base_cost, 10),
    current_cost = greatest(current_cost, 10)
where feature_key = 'room_mockup'
  and (base_cost < 10 or current_cost < 10);
