# Studio text fonts (F32)

Open-licensed lookalikes of Instagram's text styles. All SIL OFL 1.1 (license text in `OFL-*.txt`). Downloaded 2026-12-03
from https://github.com/google/fonts (raw `main`, the path below). The same TTFs are copied to `apps/web/public/fonts/`
for the Studio preview (a test checks they are identical).

| id | font | files | source path |
|---|---|---|---|
| classic | Poppins | Poppins-Regular, Poppins-Bold | ofl/poppins |
| modern | Bebas Neue | BebasNeue-Regular | ofl/bebasneue |
| strong | Anton | Anton-Regular | ofl/anton |
| typewriter | Courier Prime | CourierPrime-Regular, CourierPrime-Bold | ofl/courierprime |
| neon | Pacifico | Pacifico-Regular | ofl/pacifico |
| serif | DM Serif Display | DMSerifDisplay-Regular | ofl/dmserifdisplay |
| clean | Inter | Inter-SemiBold | ofl/inter (2026-12-22: the variable font fixed at weight 600, optical size 28, Latin characters only; made with fontTools) |

id to file map: `STUDIO_FONT_FILES` in `packages/media/src/edl-run.ts`.
