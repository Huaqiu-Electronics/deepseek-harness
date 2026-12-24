/** Types for the native-tools staging module used by the packaging scripts. */

/** One entry of the staged manifest. */
export interface NativeToolManifestEntry {
  readonly available: true
  readonly executable: string
  readonly version: string
  /** Safe relative application directory under the native-tools root, when the tool owns a directory tree. */
  readonly directory?: string
  readonly source?: string
  readonly sha256?: string
}

/** Manifest written beside the staged executables. */
export interface NativeToolsManifest {
  readonly platform: string
  readonly architecture: string
  readonly tools: Record<string, NativeToolManifestEntry>
}

/** Result of staging one tool. */
export interface StagedTool {
  readonly executable: string
  readonly version: string
}

export declare const NATIVE_TOOLS_PLATFORM: 'win32'
export declare const NATIVE_TOOLS_ARCHITECTURE: 'x64'
export declare const GLTFPACK_VERSION: string
export declare const GLTFPACK_ARCHIVE: string
export declare const GLTFPACK_URL: string
export declare const GLTFPACK_SHA256: string
export declare const KICAD_OPEN_POC_VERSION: string
export declare const KICAD_OPEN_POC_EXECUTABLE: string
export declare const KICAD_OPEN_POC_URL: string
export declare const KICAD_OPEN_POC_SHA256: string
export declare const SEVENZIP_VERSION: string
export declare const SEVENZIP_ARCHIVE: string
export declare const SEVENZIP_URL: string
export declare const SEVENZIP_SHA256: string
export declare const SEVENZIP_ENTRY: string
export declare const SEVENZIP_EXECUTABLE: string
export declare const ARIA2_VERSION: string
export declare const ARIA2_ARCHIVE: string
export declare const ARIA2_RELEASE: string
export declare const ARIA2_URL: string
export declare const ARIA2_SHA256: string
export declare const ARIA2_ENTRY: string
export declare const ARIA2_EXECUTABLE: string
export declare const HQDFM_VERSION: string
export declare const HQDFM_ARCHIVE: string
export declare const HQDFM_URL: string
export declare const HQDFM_SHA256: string
export declare const HQDFM_EXECUTABLE: string
export declare const HQDFM_DIRECTORY: string
export declare const HQDFM_RUNTIME_FILES: readonly string[]
export declare const NATIVE_TOOLS_MANIFEST: string
/** Pinned upstream release: URL and digest with no substitute. */
export declare const GLTFPACK_PIN: { readonly url: string, readonly sha256: string }
/** Pinned 7-Zip release: URL and digest with no substitute. */
export declare const SEVENZIP_PIN: { readonly url: string, readonly sha256: string }
/** Pinned aria2 release: URL and digest with no substitute. */
export declare const ARIA2_PIN: { readonly url: string, readonly sha256: string }
/** Pinned kicad-open-poc release: URL and digest with no substitute. */
export declare const KICAD_OPEN_POC_PIN: { readonly url: string, readonly sha256: string }
/** Pinned HQDFM release: URL and digest with no substitute. */
export declare const HQDFM_PIN: { readonly url: string, readonly sha256: string }

export declare function nativeToolsDirectory(buildRoot: string): string
export declare function nativeToolsTargetDirectory(buildRoot: string): string
export declare function nativeToolsCacheRoot(environment?: NodeJS.ProcessEnv, home?: string): string
export declare function gltfpackArchivePath(cacheRoot: string): string
export declare function sevenZipArchivePath(cacheRoot: string): string
export declare function aria2ArchivePath(cacheRoot: string): string
export declare function hqdfmArchivePath(cacheRoot: string): string
export declare function kicadOpenPocPath(cacheRoot: string): string
export declare function fileDigest(path: string): string
export declare function isPinnedArchive(path: string, sha256?: string): boolean
export declare function resetDirectory(directory: string): string
export declare function isStagedExecutable(path: string): boolean
export declare function packageVersion(packageFile: string): string

export declare function stageXiaoqiu(options: {
  readonly sourceDirectory: string
  readonly destination: string
  readonly run?: (directory: string) => void
}): StagedTool

export declare function ensurePinnedArchive(options: {
  readonly path: string
  readonly label: string
  readonly download?: (url: string, destination: string) => Promise<void>
  readonly warn: (message: string) => void
  readonly pin: { readonly url: string, readonly sha256: string }
}): Promise<string | undefined>

export declare function ensureGltfpackArchive(options: {
  readonly cacheRoot: string
  readonly download?: (url: string, destination: string) => Promise<void>
  readonly warn: (message: string) => void
  readonly pin?: { readonly url: string, readonly sha256: string }
}): Promise<string | undefined>

export declare function ensureSevenZipArchive(options: {
  readonly cacheRoot: string
  readonly download?: (url: string, destination: string) => Promise<void>
  readonly warn: (message: string) => void
  readonly pin?: { readonly url: string, readonly sha256: string }
}): Promise<string | undefined>

export declare function ensureAria2Archive(options: {
  readonly cacheRoot: string
  readonly download?: (url: string, destination: string) => Promise<void>
  readonly warn: (message: string) => void
  readonly pin?: { readonly url: string, readonly sha256: string }
}): Promise<string | undefined>

export declare function ensureKicadOpenPoc(options: {
  readonly cacheRoot: string
  readonly download?: (url: string, destination: string) => Promise<void>
  readonly warn: (message: string) => void
  readonly pin?: { readonly url: string, readonly sha256: string }
}): Promise<string | undefined>

export declare function ensureHqdfmArchive(options: {
  readonly cacheRoot: string
  readonly environment?: NodeJS.ProcessEnv
  readonly download?: (url: string, destination: string) => Promise<void>
  readonly warn: (message: string) => void
  readonly pin?: { readonly url: string, readonly sha256: string }
}): Promise<string | undefined>

export declare function downloadKicadOpenPoc(url: string, destination: string): Promise<void>

export declare function stageKicadOpenPoc(options: {
  readonly executable: string
  readonly destination: string
  readonly sha256?: string
}): boolean

export declare function stageGltfpack(options: {
  readonly archive: string
  readonly destination: string
  readonly extract?: (archive: string, directory: string) => Promise<void>
}): Promise<boolean>

export declare function stageSevenZip(options: {
  readonly archive: string
  readonly destination: string
  readonly extract?: (archive: string, directory: string) => Promise<void>
}): Promise<boolean>

export declare function stageAria2(options: {
  readonly archive: string
  readonly destination: string
  readonly extract?: (archive: string, directory: string) => Promise<void>
}): Promise<boolean>

export declare function stageHqdfm(options: {
  readonly archive: string
  readonly destination: string
  readonly extract?: (archive: string, directory: string) => Promise<void>
}): Promise<boolean>

export declare function writeManifest(directory: string, manifest: NativeToolsManifest): string
export declare function validateStagedNativeTools(directory: string, manifest: NativeToolsManifest): void

export declare function stageNativeTools(options: {
  readonly buildRoot: string
  readonly xiaoqiuSource: string
  readonly cacheRoot: string
  readonly environment?: NodeJS.ProcessEnv
  readonly warn?: (message: string) => void
  readonly stageXiaoqiu?: (options: { readonly sourceDirectory: string, readonly destination: string }) => StagedTool
  readonly ensureArchive?: (options: {
    readonly cacheRoot: string
    readonly warn: (message: string) => void
  }) => Promise<string | undefined>
  readonly stageGltfpack?: (options: { readonly archive: string, readonly destination: string }) => Promise<boolean>
  readonly ensureSevenZip?: (options: {
    readonly cacheRoot: string
    readonly warn: (message: string) => void
  }) => Promise<string | undefined>
  readonly stageSevenZip?: (options: { readonly archive: string, readonly destination: string }) => Promise<boolean>
  readonly ensureAria2?: (options: {
    readonly cacheRoot: string
    readonly warn: (message: string) => void
  }) => Promise<string | undefined>
  readonly stageAria2?: (options: { readonly archive: string, readonly destination: string }) => Promise<boolean>
  readonly ensureHqdfm?: (options: {
    readonly cacheRoot: string
    readonly environment?: NodeJS.ProcessEnv
    readonly warn: (message: string) => void
  }) => Promise<string | undefined>
  readonly stageHqdfm?: (options: { readonly archive: string, readonly destination: string }) => Promise<boolean>
  readonly ensureKicadOpenPoc?: (options: {
    readonly cacheRoot: string
    readonly warn: (message: string) => void
  }) => Promise<string | undefined>
  readonly stageKicadOpenPoc?: (options: { readonly executable: string, readonly destination: string }) => boolean
}): Promise<{ readonly directory: string, readonly manifest: NativeToolsManifest }>
