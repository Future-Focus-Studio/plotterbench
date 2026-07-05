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

_Nothing yet. Add entries here as work lands on `main`; they move under a new
version heading when the next release is tagged._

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
