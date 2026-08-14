# Changelog

All notable changes to Plotterbench are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

While the major version is `0`, the API and behavior are not yet stable: breaking
changes bump the minor version, and `1.0.0` marks the first publicly shipped
desktop build. New protocol/driver support and any intentional change to a
driver's emitted command stream ("blessed golden" changes) are always called out
below, because they change what the plotter physically does. Only tagged
(`vX.Y.Z`) commits are releases; pushes to `main` are not.

## [Unreleased]

### Fixed
- **AxiDraw/EBB: pen-up travels now accelerate, fixing plots that finished out of
  position.** An `SM` move runs at constant velocity, and a travel was issued as a
  single command, so the carriage was asked to reach travel speed instantly from a
  standstill. The motors could not, and quietly lost steps. Measured on an AxiDraw
  V3/A3: a plot whose travels ran at the default 80 mm/s finished **1.12 mm** out
  of position, repeatably, while every drawn stroke was perfect; the same plot at
  40 mm/s travel came back within 0.1 mm. The board's own step counter agreed with
  the host in both cases, so the steps were issued and the motors did not take
  them. Travels (and homing) are now planned as a trapezoid and emitted as several
  `SM` segments, so speed climbs and falls in steps small enough for the motors to
  follow. Drawn strokes are unchanged. **Blessed golden change:** every EBB golden
  now shows a travel as an accelerate/cruise/decelerate sequence instead of one
  move. Step totals per travel are identical, so plotted geometry is unchanged.
  DrawCore goldens are untouched — Grbl plans its own acceleration.
- "Go to origin" now uses the operator's pen and speed settings. `POST /api/home`
  took no options, so the engine fell back to the shipped defaults: the pen rose
  to the default servo height rather than the configured one, and the travel ran
  at the default 80 mm/s. On an AxiDraw that lifted the pen only part way and
  stalled the carriage, because the EBB driver has no acceleration ramping and
  cannot start that fast from a standstill. Grbl plans its own acceleration and
  reads a Z depth that is fully raised by default, so the iDraw never showed the
  fault. `Plotter.home`, `penUp`, and `penDown` now require their options
  argument, so a caller can no longer omit it and silently run the machine on
  stock values.
- A slow plot no longer aborts with a serial timeout. The reply budget was a flat
  15 s, which one move can exceed at a low pen speed: a 400 mm travel at 25 mm/s
  takes 16 s and killed the plot mid-stroke. A plotter acks a motion command when
  it ACCEPTS it into its buffer, not when the motion finishes, so the wait falls
  on whatever is sent next — the long travel returns at once and a 60 ms segment
  behind it is the command left waiting 16 s. The drivers now track when the
  device is expected to fall idle, and a move, a dwell, or a pen lift budgets for
  that backlog plus its own duration. The fixed 15 s is the floor rather than the
  whole budget, so a wedged firmware is still caught. A queued command also starts
  its clock when it reaches the wire instead of when it was queued. No change to
  the emitted command stream.
- The SVG flattener now honours the viewport of a nested (non-root) `<svg>`
  element: its `x`/`y`, its `viewBox` scale and origin, and its
  `preserveAspectRatio` alignment. A `<use>` that resolves to an `<svg>` or a
  `<symbol>` goes through the same mapping. Before this fix the content of every
  nested viewport baked in its own inner user-space, so the tiles of a
  composited or tiled SVG collapsed on top of each other in one corner. The
  raster preview renders through the browser and was always correct, so the plot
  silently disagreed with the canvas and gave no warning until pen hit paper.
  The root `<svg>` is deliberately excluded, because the page-fit stage consumes
  the root `viewBox`. This changes plotted geometry for any file that uses nested
  viewports.

## [0.1.0] - 2026-06-28

Baseline release. Source-available core: drop an SVG, set the page, plot.

### Added
- Web UI (React) + local Node server controlling pen plotters over USB serial.
- **DrawCore** driver (UUNA TEK / iDraw and other DrawCore-based plotters),
  auto-detected at VID/PID `1A86:7523` / `1A86:8040`.
- **EBB** driver for the AxiDraw family (EBB v2-series firmware), auto-detected at
  VID/PID `04D8:FD92`; hardware-validated on an AxiDraw MiniKit 2.
- SVG pipeline: flatten → transform → optimize → emit, with per-protocol pen
  settings (servo % for EBB, Z depth for DrawCore) and a metric calibration ruler.
- Plot controls: calibrate, plot, pause/resume/cancel, jog, go-to-origin, motors
  off.
- Headless capture harness with committed protocol golden files and re-render
  fidelity checks as the Layer-A software-QA gate.

[Unreleased]: https://github.com/Future-Focus-Studio/plotterbench/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/Future-Focus-Studio/plotterbench/releases/tag/v0.1.0
