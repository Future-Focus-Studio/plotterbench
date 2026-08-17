# Third-Party Notices & Clean-Room Statement

Plotterbench is original work by Future Focus Studio LLC. Its plotter drivers
were written to **interoperate** with existing plotter firmware, not by copying
any third-party source. This file records the references consulted and the
third-party materials acknowledged.

## Clean-room statement

Plotterbench speaks two plotter protocols, each implemented clean-room from
public protocol documentation and the observable behavior of the hardware:

- **DrawCore** (`server/src/drivers/drawcore.ts`) — the UUNA TEK iDraw / DrawCore
  Grbl-derived G-code interface, reimplemented for interoperability from the
  public Grbl G-code reference and the observable behavior of the hardware. The
  UUNA TEK Inkscape extensions were consulted to cross-check the wire protocol,
  specifically the **MIT-licensed** `drawcore_plotink` package acknowledged
  below.
- **EBB / EiBotBoard** (`server/src/drivers/ebb.ts`) — the AxiDraw-family serial
  protocol, reimplemented from Evil Mad Scientist's **public EBB command
  reference** (<https://evil-mad.github.io/EggBot/ebb.html>).

No source code from any third-party project was copied or transliterated into
Plotterbench. Reimplementing a published protocol for interoperability is the
express intent of these protocols' public documentation. Protocol *facts* — the
command names and argument formats (`SM`, `SP`, `SC`, `EM`, `V`, `CS` on EBB;
`G1`, `G4`, `G90`, `G92`, `$H`, `$B`, `$QP`, `$SLP` on DrawCore), USB VID/PID
identifiers, the H-bot/CoreXY step relationship, microstepping step counts, and
the EBB's servo-position time units — are not copyrightable; their use is what
interoperability requires.

## Provenance of numeric calibration values

The EBB driver uses a small set of scalar hardware constants — pen-lift servo
endpoints, the 25 kHz step-rate ceiling, the high-resolution top speed, and
microstepping step scale. These are **functional facts** about Evil Mad
Scientist's hardware, grounded in the public EBB `SC`/`EM` command reference,
the standard RC-servo pulse range, and published AxiDraw hardware figures. They
necessarily match the values Evil Mad Scientist's own software uses, because
they describe the same physical machine. The pen-settle timing model and servo
sweep-rate defaults in `ebb.ts` are Plotterbench's own conservative choices, not
taken from any third-party source.

## Note on the GPL-licensed AxiDraw Inkscape extension

Evil Mad Scientist's AxiDraw Inkscape extension (`axidrawinternal`:
`motion.py`, `axidraw_conf.py`, `pen_handling.py`, etc.) is licensed under the
**GNU GPL v2-or-later**. It was reviewed only to understand the publicly
documented protocol and hardware behavior. **No code, and no copyrightable
expression, from those GPL files was copied or translated into Plotterbench.**
In particular, the AxiDraw extension's trapezoidal acceleration/deceleration
planner, its `LM`/`LT` accumulator math, its dripfeed command queue, and its
pen-handling state machine were **deliberately not used** — Plotterbench's
motion and pen logic are independent and substantially simpler. The reference
materials themselves are kept out of version control (`reference_drivers/` is
git-ignored) and are not redistributed.

## Note on the GPL-licensed iDraw Inkscape extension

The UUNA TEK iDraw Inkscape extension ships two packages under different terms.
The `idraw2_0internal` package (`idraw.py`, `motion.py`, `pen_handling.py`,
`serial_utils.py`, `dripfeed.py`, etc.) is licensed under the **GNU GPL
v2-or-later**. It was reviewed only to identify which package carries the wire
protocol, and to confirm that Plotterbench needs nothing from it. **No code, and
no copyrightable expression, from those GPL files was copied or translated into
Plotterbench.** In particular, that package's trajectory planner, its
pen-handling state machine, its dripfeed command queue, and its SVG digest and
clipping code were **deliberately not used**. Plotterbench's DrawCore driver
issues absolute `G90 G1` moves and plans no motion of its own, because the
Grbl-derived firmware plans its own acceleration. Everything Plotterbench needed
from the extension bundle came instead from the MIT-licensed `drawcore_plotink`
package acknowledged below. As with the AxiDraw reference, these materials are
kept out of version control and are not redistributed.

## Acknowledgements

### plotink — Evil Mad Scientist Laboratories (MIT License)

<https://github.com/evil-mad/plotink>

`plotink` is Evil Mad Scientist's MIT-licensed Python library for the EiBotBoard.
We consulted it (notably `ebb_serial.py` and `ebb_motion.py`) to **cross-check
command semantics** — argument order of the `SM` move command, the set of query
commands that return no `OK` acknowledgement, and the chunking approach for a
timed hardware pause. Plotterbench's EBB driver is an independent TypeScript
implementation; no `plotink` code was copied.

```
The MIT License (MIT)

Copyright (c) Windell H. Oskay, Evil Mad Scientist Laboratories

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

### drawcore_plotink — UUNA TEK / iDraw team (MIT License)

`drawcore_plotink` is the MIT-licensed Python package distributed inside the
UUNA TEK iDraw Inkscape extension, and it is that bundle's DrawCore counterpart
to Evil Mad Scientist's `plotink`. We consulted it (notably `drawcore_serial.py`
and `drawcore_motion.py`) to **cross-check the DrawCore wire protocol**: the USB
VID/PID pairs that identify the board, the 115200 baud rate, the `$B`-then-`v`
version handshake and its `DrawCore` reply prefix, the set of query commands that
return no `ok` acknowledgement, the `$H`, `$SLP` and `$QP` commands, and the use
of a `G1` `Z` move to drive the pen servo. Plotterbench's DrawCore driver is an
independent TypeScript implementation; no `drawcore_plotink` code was copied or
transliterated. Its MIT terms permit this use, and its notice is reproduced here
as those terms require.

```
The MIT License (MIT)

Copyright (c) 2025 idraw team

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

### SVGO — Kir Belevich and contributors (MIT License)

<https://github.com/svg/svgo>

`svgo` is the MIT-licensed SVG optimizer that powers the "SVGOMG" web GUI. It is
bundled as an **optional SVG preprocessing step** (the "Optimize SVG" toggle),
run over the SVG document before flattening. SVGO and its full dependency tree
are permissive (MIT / BSD / ISC / Blue Oak / CC0) and impose no copyleft or
source-disclosure obligation; the only requirement is retaining the copyright and
license notices below in copies of the software, including any bundled or
minified web / desktop build where the original `node_modules/*/LICENSE` files
are not present.

```
MIT License

Copyright (c) Kir Belevich

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

#### SVGO transitive dependencies

SVGO (verified against `svgo@4.0.1`) pulls in the following permissive
dependencies. Their required copyright + license notices are reproduced below,
grouped by license. Re-verify with `npm ls svgo --all` whenever the pinned SVGO
version changes.

| Package | License | Copyright |
|---|---|---|
| `svgo` | MIT | Kir Belevich |
| `commander` | MIT | 2011 TJ Holowaychuk |
| `css-tree` | MIT | 2016–2026 Roman Dvornov |
| `csso` | MIT | 2015–2021 Roman Dvornov; 2011–2015 Sergey Kryzhanovsky |
| `dom-serializer` | MIT | 2014 The cheeriojs contributors |
| `css-select` | BSD-2-Clause | Felix Böhm |
| `css-what` | BSD-2-Clause | Felix Böhm |
| `domelementtype` | BSD-2-Clause | Felix Böhm |
| `domhandler` | BSD-2-Clause | Felix Böhm |
| `domutils` | BSD-2-Clause | Felix Böhm |
| `entities` | BSD-2-Clause | Felix Böhm |
| `nth-check` | BSD-2-Clause | Felix Böhm |
| `source-map-js` | BSD-3-Clause | 2009–2011 Mozilla Foundation and contributors |
| `boolbase` | ISC | (ISC, per package manifest) |
| `picocolors` | ISC | 2021–2024 Oleksii Raspopov, Kostiantyn Denysov, Anton Verinov |
| `sax` | BlueOak-1.0.0 | Isaac Z. Schlueter and contributors |
| `mdn-data` | CC0-1.0 | Mozilla (public-domain dedication — no attribution required) |

The MIT-licensed transitive packages (`commander`, `css-tree`, `csso`,
`dom-serializer`) are covered by the MIT permission + warranty text reproduced
above for SVGO, together with their individual copyright lines in the table. The
remaining distinct license texts follow.

**BSD 2-Clause** — applies to `css-select`, `css-what`, `domelementtype`,
`domhandler`, `domutils`, `entities`, `nth-check`:

```
Copyright (c) Felix Böhm
All rights reserved.

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are met:

Redistributions of source code must retain the above copyright notice, this
list of conditions and the following disclaimer.

Redistributions in binary form must reproduce the above copyright notice, this
list of conditions and the following disclaimer in the documentation and/or
other materials provided with the distribution.

THIS IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND ANY
EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED
WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE
FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL
DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR
SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER
CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY,
OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
OF THIS, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
```

**BSD 3-Clause** — applies to `source-map-js`:

```
Copyright (c) 2009-2011, Mozilla Foundation and contributors
All rights reserved.

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are met:

* Redistributions of source code must retain the above copyright notice, this
  list of conditions and the following disclaimer.

* Redistributions in binary form must reproduce the above copyright notice,
  this list of conditions and the following disclaimer in the documentation
  and/or other materials provided with the distribution.

* Neither the names of the Mozilla Foundation nor the names of project
  contributors may be used to endorse or promote products derived from this
  software without specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND
ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED
WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE
FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL
DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR
SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER
CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY,
OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
```

**ISC** — applies to `boolbase` and `picocolors`:

```
ISC License

Copyright (c) 2021-2024 Oleksii Raspopov, Kostiantyn Denysov, Anton Verinov

Permission to use, copy, modify, and/or distribute this software for any
purpose with or without fee is hereby granted, provided that the above
copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR
ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF
OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.
```

(`boolbase` declares `ISC` in its manifest and ships no separate license file;
the standard ISC terms above apply.)

**Blue Oak Model License 1.0.0** — applies to `sax`:

```
# Blue Oak Model License

Version 1.0.0

## Purpose

This license gives everyone as much permission to work with
this software as possible, while protecting contributors
from liability.

## Acceptance

In order to receive this license, you must agree to its
rules.  The rules of this license are both obligations
under that agreement and conditions to your license.
You must not do anything with this software that triggers
a rule that you cannot or will not follow.

## Copyright

Each contributor licenses you to do everything with this
software that would otherwise infringe that contributor's
copyright in it.

## Notices

You must ensure that everyone who gets a copy of
any part of this software from you, with or without
changes, also gets the text of this license or a link to
<https://blueoakcouncil.org/license/1.0.0>.

## Excuse

If anyone notifies you in writing that you have not
complied with [Notices](#notices), you can keep your
license by taking all practical steps to comply within 30
days after the notice.  If you do not do so, your license
ends immediately.

## Patent

Each contributor licenses you to do everything with this
software that would otherwise infringe any patent claims
they can license or become able to license.

## Reliability

No contributor can revoke this license.

## No Liability

***As far as the law allows, this software comes as is,
without any warranty or condition, and no contributor
will be liable to anyone for any damages related to this
software or this license, under any kind of legal claim.***
```

`mdn-data` is released under **CC0 1.0 Universal**, a public-domain dedication
that imposes no attribution or notice requirement; it is listed here only for
completeness of the dependency tree.

### EBB command reference — Evil Mad Scientist Laboratories

<https://evil-mad.github.io/EggBot/ebb.html>

The public EiBotBoard command-set documentation, used as the authoritative
specification for Plotterbench's EBB driver.

---

*"AxiDraw", "EggBot", "NextDraw", "UUNA TEK", "iDraw", and "DrawCore" are
trademarks of their respective owners. Plotterbench is an independent,
unaffiliated tool that interoperates with these machines; references to them
describe compatibility only.*
