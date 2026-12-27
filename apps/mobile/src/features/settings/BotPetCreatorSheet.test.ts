// oxlint-disable t3code/no-mock-soup-in-tests -- mocks Expo native image picker, manipulator, and file system modules in jsdom.
import { BOT_PET_MAX_FRAME_BYTES, BOT_PET_PACK_DIMENSION } from "@t3tools/contracts";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  endHandoff: vi.fn(),
  launchImageLibraryAsync: vi.fn(),
  manipulate: vi.fn(),
  resize: vi.fn(),
  renderAsync: vi.fn(),
  contextRelease: vi.fn(),
  saveAsync: vi.fn(),
  imageRelease: vi.fn(),
  deletedFiles: [] as string[],
}));

vi.mock("react-native", () => ({
  Image: () => null,
  ScrollView: () => null,
  View: () => null,
}));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ bottom: 0 }),
}));
vi.mock("@react-navigation/native", () => ({
  StackActions: { push: vi.fn() },
  useNavigation: () => ({ dispatch: vi.fn() }),
}));
vi.mock("../../components/ui/AppText", () => ({
  AppText: () => null,
  AppTextInput: () => null,
}));
vi.mock("../../components/ui/Button", () => ({ Button: () => null }));
vi.mock("../../components/ui/Sheet", () => ({ Sheet: () => null }));
vi.mock("../bot/BotPetIcon", () => ({ BotPetIcon: () => null }));
vi.mock("./appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => ({ themeVariables: {} }),
}));
vi.mock("../../state/bot", () => ({ setPreferredBotEnvironmentId: vi.fn() }));
vi.mock("../../state/botPets", () => ({
  useBotPetActions: () => ({ upsert: vi.fn(), reconcileConnected: vi.fn() }),
  useFetchCustomBotPetPack: () => vi.fn(),
  useMergedBotPetCatalog: () => ({
    activePacks: [],
    allPacks: [],
    activeById: new Map(),
    sourceEnvIdByPetId: new Map(),
    sourceEnvIdByDigest: new Map(),
  }),
}));
vi.mock("../../state/server", () => ({
  serverEnvironment: { ensureBot: { kind: "ensureBot" } },
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => vi.fn() }));
vi.mock("../../state/use-composer-drafts", () => ({
  appendComposerDraftText: vi.fn(),
  getComposerDraftSnapshot: () => ({ text: "", attachments: [] }),
}));
vi.mock("../../lib/foreground-handoff", () => ({
  beginForegroundHandoff: () => mocks.endHandoff,
}));
vi.mock("expo-image-picker", () => ({
  launchImageLibraryAsync: (...args: unknown[]) => mocks.launchImageLibraryAsync(...args),
}));
vi.mock("expo-image-manipulator", () => ({
  SaveFormat: { WEBP: "webp" },
  ImageManipulator: {
    manipulate: (...args: unknown[]) => {
      mocks.manipulate(...args);
      const context = {
        resize: (...resizeArgs: unknown[]) => {
          mocks.resize(...resizeArgs);
          return context;
        },
        renderAsync: () => mocks.renderAsync(),
        release: () => mocks.contextRelease(),
      };
      return context;
    },
  },
}));
vi.mock("expo-file-system", () => ({
  File: class MockFile {
    readonly exists = true;
    readonly uri: string;
    constructor(uri: string) {
      this.uri = uri;
    }
    delete() {
      mocks.deletedFiles.push(this.uri);
    }
  },
}));

import { pickAndResizeMobileBotPetPhoto } from "./BotPetCreatorSheet";

const resolve = (value: unknown) => (typeof value === "string" ? value : String(value));

// Produces a base64 string decoding to `byteLength` bytes.
function base64OfBytes(byteLength: number): string {
  return "A".repeat(Math.ceil(byteLength / 3) * 4);
}

beforeEach(() => {
  mocks.endHandoff.mockReset();
  mocks.launchImageLibraryAsync.mockReset();
  mocks.manipulate.mockReset();
  mocks.resize.mockReset();
  mocks.renderAsync.mockReset();
  mocks.contextRelease.mockReset();
  mocks.saveAsync.mockReset();
  mocks.imageRelease.mockReset();
  mocks.deletedFiles = [];
  mocks.renderAsync.mockResolvedValue({
    saveAsync: (...args: unknown[]) => mocks.saveAsync(...args),
    release: () => mocks.imageRelease(),
  });
});

describe("pickAndResizeMobileBotPetPhoto", () => {
  it("returns canceled and ends foreground handoff when the user cancels the picker", async () => {
    mocks.launchImageLibraryAsync.mockResolvedValue({ canceled: true, assets: null });

    const result = await pickAndResizeMobileBotPetPhoto(resolve as never);

    expect(result).toEqual({ kind: "canceled" });
    expect(mocks.manipulate).not.toHaveBeenCalled();
    expect(mocks.endHandoff).toHaveBeenCalledTimes(1);
  });

  it("decodes and resizes once, steps down WebP quality until within byte cap, cleans up temp files, and releases handles", async () => {
    mocks.launchImageLibraryAsync.mockResolvedValue({
      canceled: false,
      assets: [{ uri: "file:///camera/photo.jpg", fileName: "mochi.jpg" }],
    });
    const tooLarge = base64OfBytes(BOT_PET_MAX_FRAME_BYTES + 1024);
    const fits = base64OfBytes(2046);
    mocks.saveAsync
      .mockResolvedValueOnce({ uri: "file:///tmp/q85.webp", base64: tooLarge })
      .mockResolvedValueOnce({ uri: "file:///tmp/q70.webp", base64: fits });

    const result = await pickAndResizeMobileBotPetPhoto(resolve as never);

    expect(mocks.manipulate).toHaveBeenCalledTimes(1);
    expect(mocks.manipulate).toHaveBeenCalledWith("file:///camera/photo.jpg", {
      maxWidth: BOT_PET_PACK_DIMENSION * 2,
      maxHeight: BOT_PET_PACK_DIMENSION * 2,
    });
    expect(mocks.resize).toHaveBeenCalledWith({
      width: BOT_PET_PACK_DIMENSION,
      height: BOT_PET_PACK_DIMENSION,
    });
    expect(mocks.saveAsync).toHaveBeenNthCalledWith(1, {
      format: "webp",
      compress: 0.85,
      base64: true,
    });
    expect(mocks.saveAsync).toHaveBeenNthCalledWith(2, {
      format: "webp",
      compress: 0.7,
      base64: true,
    });
    expect(result).toEqual({
      kind: "picked",
      photo: {
        base64: fits,
        previewUri: `data:image/webp;base64,${fits}`,
        sizeBytes: 2046,
        fileName: "mochi.jpg",
      },
    });
    expect(mocks.deletedFiles).toEqual(["file:///tmp/q85.webp", "file:///tmp/q70.webp"]);
    expect(mocks.contextRelease).toHaveBeenCalledTimes(1);
    expect(mocks.imageRelease).toHaveBeenCalledTimes(1);
    expect(mocks.endHandoff).toHaveBeenCalledTimes(1);
  });

  it("returns an error when every quality step exceeds the byte limit and still cleans up temp files and releases handles", async () => {
    mocks.launchImageLibraryAsync.mockResolvedValue({
      canceled: false,
      assets: [{ uri: "file:///camera/huge.jpg", fileName: "huge.jpg" }],
    });
    const tooLarge = base64OfBytes(BOT_PET_MAX_FRAME_BYTES + 512);
    mocks.saveAsync
      .mockResolvedValueOnce({ uri: "file:///tmp/q85.webp", base64: tooLarge })
      .mockResolvedValueOnce({ uri: "file:///tmp/q70.webp", base64: tooLarge })
      .mockResolvedValueOnce({ uri: "file:///tmp/q55.webp", base64: tooLarge });

    const result = await pickAndResizeMobileBotPetPhoto(resolve as never);

    expect(result.kind).toBe("error");
    expect(mocks.saveAsync).toHaveBeenCalledTimes(3);
    expect(mocks.deletedFiles).toEqual([
      "file:///tmp/q85.webp",
      "file:///tmp/q70.webp",
      "file:///tmp/q55.webp",
    ]);
    expect(mocks.contextRelease).toHaveBeenCalledTimes(1);
    expect(mocks.imageRelease).toHaveBeenCalledTimes(1);
    expect(mocks.endHandoff).toHaveBeenCalledTimes(1);
  });

  it("releases both handles and ends foreground handoff when saveAsync throws", async () => {
    mocks.launchImageLibraryAsync.mockResolvedValue({
      canceled: false,
      assets: [{ uri: "file:///camera/broken.jpg", fileName: null }],
    });
    mocks.saveAsync.mockRejectedValueOnce(new Error("WebP encoder crashed"));

    const result = await pickAndResizeMobileBotPetPhoto(resolve as never);

    expect(result).toEqual({ kind: "error", message: "WebP encoder crashed" });
    expect(mocks.contextRelease).toHaveBeenCalledTimes(1);
    expect(mocks.imageRelease).toHaveBeenCalledTimes(1);
    expect(mocks.endHandoff).toHaveBeenCalledTimes(1);
  });
});
