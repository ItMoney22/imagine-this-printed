-- Three credit prices that kept under 20% at the deepest pack (10,000 ITC for $70 = $0.007 each).
-- David approved these numbers 2026-12-19 (Watchtower fc7f2a41).
--   3d_convert      89 -> 90   Tripo $0.50
--   tryon_standard  10 -> 14   FASHN $0.075 (try-on is still switched off)
--   tryon_premium   25 -> 27   FASHN $0.15, two poses
--
-- Writes imagination_pricing only: no wallet, no ledger row, no order. It only ever raises, so a price an
-- admin has already set higher stays, and a second run changes nothing. The code floors the same three
-- prices (FLOOR_ITC in backend/config/itc-pricing.ts), so it charges right before and after this runs.
-- Apply with the ship, not ahead of it.
--
-- Rollback:
--   update public.imagination_pricing p set base_cost = v.itc, current_cost = v.itc
--   from (values ('3d_convert', 89), ('tryon_standard', 10), ('tryon_premium', 25)) as v(feature_key, itc)
--   where p.feature_key = v.feature_key;

update public.imagination_pricing p
set base_cost = greatest(p.base_cost, v.itc),
    current_cost = greatest(p.current_cost, v.itc)
from (values ('3d_convert', 90), ('tryon_standard', 14), ('tryon_premium', 27)) as v(feature_key, itc)
where p.feature_key = v.feature_key
  and (p.base_cost < v.itc or p.current_cost < v.itc);
