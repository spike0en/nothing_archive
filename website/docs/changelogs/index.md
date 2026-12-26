---
title: OTA Changelogs
sidebar_label: OTA Changelogs
pagination_label: OTA Changelogs
sidebar_position: 1
slug: /changelogs
pagination_prev: firmware
pagination_next: guides
description: Official Nothing OS update changelogs, build number anatomy, update cadence timelines, and model update directories.
---

# Nothing OS Updates & Changelogs

Browse official Nothing OS release notes by phone model, or [compare builds and find OTA upgrade paths](/compare).
For full hardware specs, model numbers, audio, watches, and accessories, see the [Device Catalog](/docs/devices).

## Select Your Device

import DeviceGrid from '@site/src/components/DeviceGrid';

<DeviceGrid />

## How Updates Work

### 1. Phased Regional Rollouts
Nothing OS updates roll out in staged phases over several days so the software team can monitor stability before global deployment.
* **Manual Sideloading**: Official incremental and full update packages are available in the [Firmware](../firmware.md) section. You can also update manually by following the [Sideloading Guides](../guides.md).

### 2. Update Frequency & Cadence
Nothing OS devices generally target a **bi-monthly** (every two months) update cycle.
* **Cadence Expectations**: All Nothing phones receive at least one update within a two-month period. This is an approximate calendar-based schedule rather than a strict 60-day interval. For example, if an update releases on March 5, the next update typically arrives before the end of May rather than exactly 60 days later.
* **Model-Specific Timings**: Different device models do not receive updates on the same date. Simultaneous rollouts can occur, but each model follows its own development and testing cycle.
* **Hotfixes**: The software team may release mid-cycle hotfix updates when critical issues require urgent fixes.
* **Launch Phase**: Newly launched devices typically receive more frequent updates during their first few months for bug fixes, battery and performance optimization, and camera tuning.

### 3. Understanding Build Numbers
Nothing OS software build numbers contain structured metadata about the build itself.

The table below breaks down two sample builds: `FroggerPro-C5.0-260902-1559` and `Asteroids-B4.1-260414-1749`.

| Component | `FroggerPro-C5.0-260902-1559` | `Asteroids-B4.1-260414-1749` | Description |
| :--- | :--- | :--- | :--- |
| **Device Codename** | `FroggerPro` | `Asteroids` | Codename representing the specific device (Phone (4a) Pro vs Phone (3a)) |
| **Android Version** | `C` | `B` | Android version codename character (e.g. `C` = Cinnamon Bun/Android 17, `B` = Baklava/Android 16, `V` = Vanilla Ice Cream/Android 15, `U` = Upside Down Cake/Android 14) |
| **Nothing OS Version** | `5.0` | `4.1` | Nothing OS version number |
| **Build Date** | `260902` (September 02, 2026) | `260414` (April 14, 2026) | The compilation date in `YYMMDD` format |
| **Build Time** | `1559` | `1749` | The compilation time in `HHMM` 24-hour format |

:::info[Build Date vs. Public Rollout]
Every software build undergoes internal quality assurance and testing before release. A delay between the compilation date and the public rollout date is normal.

For example, `Asteroids-B4.1-260414-1749` compiled on April 14 and rolled out on April 24. The bi-monthly countdown for the next update starts on the public rollout date rather than the compilation date. The next OTA update ([`Asteroids-B4.1-260810-1153`](./asteroids/Asteroids-B4.1-260810-1153.md)) arrived on August 19, 2026.
:::

### 4. Security Patch Integration
A software build does not always include the latest monthly Android security patch. Security patch integration depends on Google's release schedule, Nothing's development cycle, and build cut-off dates.

### 5. Feature Parity & Model Differences
Each Nothing and CMF device follows a development cycle tailored to its hardware. Do not compare version numbers or release timing directly between different device generations.
* **Trickle-Down Features**: Features introduced on newer models gradually reach older devices over time, unless hardware limitations apply. Newer models may receive priority during launch windows.
* **Version Parity**: The same version number (for example, Nothing OS 4.1) on two different devices does not guarantee identical features. Camera modes and lock screen effects depend on each model's hardware and rollout schedule.

:::tip[Technical Background]
To learn more about the development, testing, and distribution process behind Nothing OS updates, read the community article:
**[Inside a Major Nothing OS Update](https://nothing.community/d/47051-inside-a-major-nothing-os-update)**
:::
