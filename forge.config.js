import { FusesPlugin } from "@electron-forge/plugin-fuses";
import { FuseV1Options, FuseVersion } from "@electron/fuses";

export default {
  packagerConfig: {
    asar: true,
    executableName: "financeapp", // the Linux installers look for this name
    icon: "assets/icon", // .ico on Windows, .icns on macOS
    ignore: [/^\/(test|docs|\.github|\.impeccable)($|\/)/, /^\/(PRODUCT|DESIGN)\.md$/, /^\/renderer\/input\.css$/, /^\/assets\/icon\.(ico|icns)$/, /^\/tailwind\.config\.cjs$/],
  },
  rebuildConfig: {},
  makers: [
    { name: "@electron-forge/maker-squirrel", config: { setupIcon: "assets/icon.ico" } },
    // A portable zip for macOS and every Linux distribution; .deb for Debian and Ubuntu.
    { name: "@electron-forge/maker-zip", platforms: ["darwin", "linux"] },
    { name: "@electron-forge/maker-deb", config: { options: { categories: ["Office", "Finance"], icon: "assets/icon.png" } } },
  ],
  plugins: [
    { name: "@electron-forge/plugin-auto-unpack-natives", config: {} },
    // Lock down Electron features the app doesn't need, at package time.
    new FusesPlugin({
      version: FuseVersion.V1,
      [FuseV1Options.RunAsNode]: false,
      [FuseV1Options.EnableCookieEncryption]: true,
      [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
      [FuseV1Options.EnableNodeCliInspectArguments]: false,
      [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
      [FuseV1Options.OnlyLoadAppFromAsar]: true,
    }),
  ],
};
