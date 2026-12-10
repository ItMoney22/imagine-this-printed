# ITP real-photo status — 2026-12-10 (task 5c292de8)

Read as a shopper (anon key, `products?status=eq.active`) on 2026-12-10.

**Status: nothing to ingest.** The pass-1 shoot card (2224bf29) was closed on David's
ruling "Not now" (option C), not by a shoot. No real product photo exists for any live
product; `metadata.image_provenance` is set on 0 of 45 live products.

Scope has grown since the 2026-10-12 plan: 45 live products (was 36), 27 carry
`metadata.ai_generated` (was 18), and 4 3D-print/DTF products still have one image.

The shoot plan, drop folders and ingest/status scripts from the first window
(commit 5371acb, docs/real-photo-shoot-2026-10-12.md, backend/scripts/real-photos/)
live on Earth's ITP checkout only; that branch was never pushed. When a shoot happens,
push that branch first, then: ingest dry-run -> `--apply --by <who>` ->
`real-photo-status --check-urls` -> walk each product page at 390 + 1400.

## Decisions (unchanged from 2026-10-12)
1. Done = 3 real photos with a real photo leading (2 = partial).
2. AI mockups stay as secondary images, tagged `ai_mockup` in `metadata.image_provenance`.
3. Partial passes are fine: pass 1 = seasonal tees, toys, DTF, hoodies; pass 2 = the rest.

## AI-flagged live products (27)
| id | name | category | images | ai_generated | real photos |
|---|---|---|---|---|---|
| `4076ed74` | Cozy Crochet Hooks and Yarn Ball Craft T-Shirt | t-shirts | 5 | yes | not shot |
| `79575289` | Celestial Orbit Nautical Metal Wall Art Print | metal-art | 2 | yes | not shot |
| `c9c6a22f` | Vintage Yarn Love Tee - Cozy Crafting Comfort | t-shirts | 6 | yes | not shot |
| `22a03eca` | Still here strong quote tshirt | shirts | 4 | yes | not shot |
| `2d9bd257` | Cutesy Christmas Cheer T-Shirt | Festive Holiday Tee | shirts | 4 | yes | not shot |
| `92fe366d` | I'm Not Bossy Leadership Hoodie | Unisex Graphic Sweatshirt | hoodies | 4 | yes | not shot |
| `eebf084e` | Funny Thanksgiving T-Shirt | Relaxed Fit Tee | shirts | 4 | yes | not shot |
| `908cf625` | Happy Thanksgiving-Shirt | Unisex Holiday Tee | shirts | 5 | yes | not shot |
| `7e57e882` | Mystic Apothecary Orb T-Shirt | Gothic Fantasy Graphic Tee | shirts | 5 | yes | not shot |
| `45573fb5` | Roar to the Skies Lion Tee | shirts | 4 | yes | not shot |
| `96abcde5` | Cosmic Encounter: Boy Meets Alien | shirts | 4 | yes | not shot |
| `2fd0e12d` | Midnight Wolves: The Hunt | shirts | 4 | yes | not shot |
| `0aba80f3` | Aqua Sprinter Cheetah Tee | shirts | 4 | yes | not shot |
| `56d895e7` | Unleashed Power Athlete Hoodie | Dynamic Sports Graphic | hoodies | 9 | yes | not shot |
| `5f60fbd0` | Gnome Abduction Funny Sci-Fi T-Shirt | Unisex Alien Tee | shirts | 5 | yes | not shot |
| `d467c2b6` | Customizable School Icon Design Template | dtf-transfers | 2 | yes | not shot |
| `26ec65e3` | Graffiti Roaring Lion Face | shirts | 4 | yes | not shot |
| `868b54ed` | Grumpy Cat Cowboy Hat Hoodie - Funny Feline Friend | hoodies | 5 | yes | not shot |
| `4c0ea310` | Neon Koi Galaxy T-Shirt | Cosmic Fish Graphic Tee | shirts | 6 | yes | not shot |
| `c97fd329` | Avian Elegance: A Symphony in Feathers | shirts | 4 | yes | not shot |
| `0dbbd1c2` | Chill Alien: Intergalactic Smoke Break | shirts | 5 | yes | not shot |
| `bec29f2d` | Hip-Hop Gorilla Swag T-Shirt | Streetwear Graphic Tee | shirts | 6 | yes | not shot |
| `385df0ea` | Stoic Samurai Cherry Blossom Tee | shirts | 6 | yes | not shot |
| `212b53fa` | Beam Me Up Retro Sci-Fi T-Shirt | Unisex Pop Art Tee | shirts | 5 | yes | not shot |
| `b4cb3371` | Too Cute To Spook Ghost T-Shirt | Halloween Unisex Tee | shirts | 6 | yes | not shot |
| `9d92b405` | Spooky Hoot Ghost Owl T-Shirt | Halloween Unisex Tee | hallo | shirts | 7 | yes | not shot |
| `5651547f` | Midnight Misfits Moon Portrait (Distressed Monochrome) | hoodies | 6 | yes | not shot |

## 3D-print / DTF products with one image (4)
| id | name | category | images | ai_generated | real photos |
|---|---|---|---|---|---|
| `19d0d6a4` | Shadow Raptor Toy Charm | 3d-prints | 1 | no | not shot |
| `ed566166` | Patriotic Heartbeat DTF | dtf-transfers | 1 | no | not shot |
| `bb5cfb7c` | Toy: The Wizard Beast | 3d-prints | 1 | no | not shot |
| `5eac6a81` | Toy: Robo Rascal | 3d-prints | 1 | no | not shot |
