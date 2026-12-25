---
sidebar_position: 8
title: Photography
description: Google Camera ports, device sensor XML configs, and stock Nothing Camera presets.
---

# Photography Resources

GCAM ports, configs, and camera presets for Nothing devices.

## Google Camera Ports

| Port | Developer |
|------|-----------|
| [BSG & MGC](https://www.celsoazevedo.com/files/android/google-camera/dev-bsg/) | BSG |
| [AGC](https://www.celsoazevedo.com/files/android/google-camera/dev-BigKaka/) | Bigkaka |
| [LMC](https://www.celsoazevedo.com/files/android/google-camera/dev-hasli/) | hasli |
| [SGCam](https://www.celsoazevedo.com/files/android/google-camera/dev-shamim/) | Shamim |

### GCAM Configs

#### Download Configs

Download `.xml` or `.agc` config files from each device folder in the repository:

#### Nothing

<div className="card-list">

- [Phone (4a)](https://github.com/spike0en/nothing_archive/tree/main/gcam/frogger)
- [Phone (3)](https://github.com/spike0en/nothing_archive/tree/main/gcam/metroid)
- [Phone (3a) & (3a) Pro](https://github.com/spike0en/nothing_archive/tree/main/gcam/asteroids)
- [Phone (2a) Series](https://github.com/spike0en/nothing_archive/tree/main/gcam/pacman)
- [Phone (2)](https://github.com/spike0en/nothing_archive/tree/main/gcam/pong)
- [Phone (1)](https://github.com/spike0en/nothing_archive/tree/main/gcam/spacewar)

</div>

#### CMF by Nothing

<div className="card-list">

- [Phone (2) Pro](https://github.com/spike0en/nothing_archive/tree/main/gcam/galaga)
- [Phone (1)](https://github.com/spike0en/nothing_archive/tree/main/gcam/tetris)

</div>

<details>
<summary>How to import GCam configs</summary>

:::note
- Camera quality varies with each configuration. Test available profiles to find what fits your shooting conditions.
- For Snapdragon and MediaTek devices, use the **Snap** and **Aweme** package variants respectively.
- Tuning XML configs for specific sensor hardware delivers better image processing than running default port settings.
- Configs may show performance regressions across major firmware updates. For example, a config made for Nothing OS 4.1 may not perform the same on Nothing OS 5.0. Try an updated config version if one is available.
- This repository stores config files in [`gcam/`](https://github.com/spike0en/nothing_archive/tree/main/gcam). Submit new `.xml` or `.agc` configs through GitHub pull requests. Read the [GCam Config Guidelines](/docs/contributing#gcam-config-guidelines) first.
:::

1. Download the config file (`.xml`) from the links above.
2. Open the downloaded GCAM app at least once. Make sure to give access to files, storage, camera, and other necessary permissions.
3. The folder for the respective cam variant will be created automatically in the root of internal storage. The path might vary but it generally follows the following:
- **AGC**: `Internal storage/Download/AGC/AGC X.Y/configs/`  
- **LMC**: `Internal storage/LMCX.Y/`  
- **SGCAM**: `Internal storage/SGCAM/X.Y.Z/XML/`

> `X.Y` or `X.Y.Z` represents the app version (e.g., `9.2` or `9.2.114`).

4. Move the downloaded `.xml` or `.agc` config file to the path mentioned in step 3.
5. Open the GCAM app again and load the config file as follows:
- For AGC: More settings Icon > Give access permissions to all files > come back > Go to **Settings**, select **Load Config**, then select the `.agc` file which you have saved under the AGC Configs folder then **Save**.
- LMC: Double-tap the empty area between the **shutter button** and the **camera switch icon**, select the config, and tap **Import**. Grant permissions if prompted.
6. The config will be applied automatically. Switch between profiles (if available) from the top bar.

</details>

## Stock Camera Presets

Resources for Nothing Camera presets:

| Source | Link |
|--------|------|
| Discord Thread | [View](https://discord.com/channels/930878214237200394/1351115520245760021) |
| Google Photos Collection | [View](https://photos.google.com/share/AF1QipMLXmA5txDQHqlHzF6OV4HhkLTMsqUx9m8_3jMNH0_MizjA7038n_j8gz4v54zTNw?pli=1&key=QUJKYVY4akFFWGVCWWtleG9DMkNCcDc1c2V5TzZB) |
| Nothing Playground | [Browse](https://playground.nothing.tech/presets) |
| Notion Doc by flo_rahil | [View](http://aromatic-perfume-9a5.notion.site/1bd0ff2f0ced80c0b32cce32f552aa4e?v=1bd0ff2f0ced8152aa23000ce56a341a) |
| Reddit Search | [r/NothingTech](https://www.reddit.com/r/NothingTech/search/?q=camera+presets&type=posts&sort=new) <br /> [r/NOTHING](https://www.reddit.com/r/NOTHING/search/?q=camera+presets&type=posts&sort=new) <br /> [r/CMFtech](https://www.reddit.com/r/CMFTech/search/?q=camera+presets&type=posts&sort=new) |
| Telegram Community | [Join](https://telegram.me/NothingTelegramCommunity) |


