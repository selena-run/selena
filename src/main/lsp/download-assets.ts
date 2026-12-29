// ⚠️⚠️ **这个文件是生成的,别手改。** 改 `scripts/lsp-download-manifest.mjs` 里的
// `PINNED` 然后重跑:`node scripts/lsp-download-manifest.mjs`。
//
// 每一条的 sha256 都是**把那个包真拖下来自己算的**,binPath 是**解开包看出来的** ——
// 不是照着上游 README 抄的。理由见那个脚本的文件头。
//
// 平台键缺席 = **上游真的不出那个构建**,不是漏填:
//   · clangd: 上游不出 linux-arm64 的构建
//   · d: 上游不出 darwin-arm64 / linux-arm64 的构建

import type { LspDownloadAsset, LspPlatform } from '../../shared/lsp'

/**
 * ⚠️ 用 `satisfies` 而不是写成 `Record<string, …>`:后者会让 `DOWNLOAD_ASSETS['clangdd']`
 *    这种拼错**编译期一声不吭**,运行期拿到 undefined,表现是那条语言在每台机器上都说
 *    「上游不出这台机器的构建」—— 一句彻头彻尾的假话。写成 satisfies 之后,拼错是红的。
 */
const ASSETS = {
  // clangd 23.1.0
  'clangd': {
    'darwin-arm64': {
      url: 'https://github.com/clangd/clangd/releases/download/23.1.0/clangd-mac-23.1.0.zip',
      sha256: '1082e6638223b785ca2daf0939f13afcd0bb95c84ee9a4bbaff4745365159253',
      unpack: 'zip',
      binPath: 'clangd_23.1.0/bin/clangd'
    },
    'darwin-x64': {
      url: 'https://github.com/clangd/clangd/releases/download/23.1.0/clangd-mac-23.1.0.zip',
      sha256: '1082e6638223b785ca2daf0939f13afcd0bb95c84ee9a4bbaff4745365159253',
      unpack: 'zip',
      binPath: 'clangd_23.1.0/bin/clangd'
    },
    'linux-x64': {
      url: 'https://github.com/clangd/clangd/releases/download/23.1.0/clangd-linux-23.1.0.zip',
      sha256: 'e53b1a96196095faedb7642cf64964f7fb9ad4a0c1f00dd2c172a3d9dcbafdfd',
      unpack: 'zip',
      binPath: 'clangd_23.1.0/bin/clangd'
    }
  },
  // lua 3.19.2
  'lua': {
    'darwin-arm64': {
      url: 'https://github.com/LuaLS/lua-language-server/releases/download/3.19.2/lua-language-server-3.19.2-darwin-arm64.tar.gz',
      sha256: '79149584320a23bd5fcd5bc31f47a1975acd8a4560a0e89036bb1016fa61687f',
      unpack: 'tar.gz',
      binPath: 'bin/lua-language-server'
    },
    'darwin-x64': {
      url: 'https://github.com/LuaLS/lua-language-server/releases/download/3.19.2/lua-language-server-3.19.2-darwin-x64.tar.gz',
      sha256: '6f2174ece5ec63bcd9d5b22b2c902445c1cd9045fafe48c62602448ebf4c09cc',
      unpack: 'tar.gz',
      binPath: 'bin/lua-language-server'
    },
    'linux-x64': {
      url: 'https://github.com/LuaLS/lua-language-server/releases/download/3.19.2/lua-language-server-3.19.2-linux-x64.tar.gz',
      sha256: '93ad326b10f6c00911dd8c450fa098332dbd8f9f45d1052f5636a2d54479b947',
      unpack: 'tar.gz',
      binPath: 'bin/lua-language-server'
    },
    'linux-arm64': {
      url: 'https://github.com/LuaLS/lua-language-server/releases/download/3.19.2/lua-language-server-3.19.2-linux-arm64.tar.gz',
      sha256: '17b8e401a874440adeb649e5024c364f2bb9d15156c74a40e56d1ae9a1b2e4f2',
      unpack: 'tar.gz',
      binPath: 'bin/lua-language-server'
    }
  },
  // zig 0.17.0
  'zig': {
    'darwin-arm64': {
      url: 'https://github.com/zigtools/zls/releases/download/0.17.0/zls-aarch64-macos.tar.xz',
      sha256: '2e451358b4f7e2d4b1fccb65db177dbb321c5a98e95f67e09aa72d6ecfb39d20',
      unpack: 'tar.xz',
      binPath: 'zls'
    },
    'darwin-x64': {
      url: 'https://github.com/zigtools/zls/releases/download/0.17.0/zls-x86_64-macos.tar.xz',
      sha256: '0801481ebf0027620db6729968c069401c7b80f376d35f9f91f480d72c393523',
      unpack: 'tar.xz',
      binPath: 'zls'
    },
    'linux-x64': {
      url: 'https://github.com/zigtools/zls/releases/download/0.17.0/zls-x86_64-linux.tar.xz',
      sha256: 'dfa4514e1868803fdf2ae56832c88b9d400094d70ea6bb136b57bcc91af10258',
      unpack: 'tar.xz',
      binPath: 'zls'
    },
    'linux-arm64': {
      url: 'https://github.com/zigtools/zls/releases/download/0.17.0/zls-aarch64-linux.tar.xz',
      sha256: '0d314f3cab30da770328e1b8c84ab89bb308e56dbc26a85ac82429ff02b44873',
      unpack: 'tar.xz',
      binPath: 'zls'
    }
  },
  // clojure 2026.10.15-11.42.38
  'clojure': {
    'darwin-arm64': {
      url: 'https://github.com/clojure-lsp/clojure-lsp/releases/download/2026.10.15-11.42.38/clojure-lsp-native-macos-aarch64.zip',
      sha256: '84df57e51e27f4ecf20d0cd65aab3296e2ebf28dbaacca4fe216b6cf20485716',
      unpack: 'zip',
      binPath: 'clojure-lsp'
    },
    'darwin-x64': {
      url: 'https://github.com/clojure-lsp/clojure-lsp/releases/download/2026.10.15-11.42.38/clojure-lsp-native-macos-amd64.zip',
      sha256: '468c261b48a7276c79cb92a82ddfce5474bc563ba6673df30cabf17a7f239ef3',
      unpack: 'zip',
      binPath: 'clojure-lsp'
    },
    'linux-x64': {
      url: 'https://github.com/clojure-lsp/clojure-lsp/releases/download/2026.10.15-11.42.38/clojure-lsp-native-linux-amd64.zip',
      sha256: 'd68acf630465cec9d3685fd958f914d9228d90a07222edd301f1a4740b8e8b76',
      unpack: 'zip',
      binPath: 'clojure-lsp'
    },
    'linux-arm64': {
      url: 'https://github.com/clojure-lsp/clojure-lsp/releases/download/2026.10.15-11.42.38/clojure-lsp-native-linux-aarch64.zip',
      sha256: '232ac0cd191070a3b7b5532135ec9f97217b82324de7e97da0b1bf81353a3c94',
      unpack: 'zip',
      binPath: 'clojure-lsp'
    }
  },
  // texlab v5.26.0
  'texlab': {
    'darwin-arm64': {
      url: 'https://github.com/latex-lsp/texlab/releases/download/v5.26.0/texlab-aarch64-macos.tar.gz',
      sha256: 'af7972ffd230711ba04ada9b69cc32ce9111d9196ba69538062872faefdbee56',
      unpack: 'tar.gz',
      binPath: 'texlab'
    },
    'darwin-x64': {
      url: 'https://github.com/latex-lsp/texlab/releases/download/v5.26.0/texlab-x86_64-macos.tar.gz',
      sha256: '6091611f756b28e1a57612b130c196df4b0bb6e22dde5cf5d890578513397daf',
      unpack: 'tar.gz',
      binPath: 'texlab'
    },
    'linux-x64': {
      url: 'https://github.com/latex-lsp/texlab/releases/download/v5.26.0/texlab-x86_64-linux.tar.gz',
      sha256: '8697bd5e479d4584b14b7eed5c320c80ec4e1d91ebefbb6801e6bf38e9971300',
      unpack: 'tar.gz',
      binPath: 'texlab'
    },
    'linux-arm64': {
      url: 'https://github.com/latex-lsp/texlab/releases/download/v5.26.0/texlab-aarch64-linux.tar.gz',
      sha256: 'a85cdfcd22454b8d8550f4b0f0620c45ab51760f302fac7a12bc18a890f70f8c',
      unpack: 'tar.gz',
      binPath: 'texlab'
    }
  },
  // toml 0.10.0
  'toml': {
    'darwin-arm64': {
      url: 'https://github.com/tamasfe/taplo/releases/download/0.10.0/taplo-darwin-aarch64.gz',
      sha256: '713734314c3e71894b9e77513c5349835eefbd52908445a0d73b0c7dc469347d',
      unpack: 'gz'
    },
    'darwin-x64': {
      url: 'https://github.com/tamasfe/taplo/releases/download/0.10.0/taplo-darwin-x86_64.gz',
      sha256: '898122cde3a0b1cd1cbc2d52d3624f23338218c91b5ddb71518236a4c2c10ef2',
      unpack: 'gz'
    },
    'linux-x64': {
      url: 'https://github.com/tamasfe/taplo/releases/download/0.10.0/taplo-linux-x86_64.gz',
      sha256: '8fe196b894ccf9072f98d4e1013a180306e17d244830b03986ee5e8eabeb6156',
      unpack: 'gz'
    },
    'linux-arm64': {
      url: 'https://github.com/tamasfe/taplo/releases/download/0.10.0/taplo-linux-aarch64.gz',
      sha256: '033681d01eec8376c3fd38fa3703c79316f5e14bb013d859943b60a07bccdcc3',
      unpack: 'gz'
    }
  },
  // gleam v1.19.2
  'gleam': {
    'darwin-arm64': {
      url: 'https://github.com/gleam-lang/gleam/releases/download/v1.19.2/gleam-v1.19.2-aarch64-apple-darwin.tar.gz',
      sha256: 'fa7c6113e162ab1d979f72e7dde3e907b87e4b30c518af178768e577d180324d',
      unpack: 'tar.gz',
      binPath: 'gleam'
    },
    'darwin-x64': {
      url: 'https://github.com/gleam-lang/gleam/releases/download/v1.19.2/gleam-v1.19.2-x86_64-apple-darwin.tar.gz',
      sha256: 'c578192530507b868c4a6c8cb7ad5d2ab0830890257f41036f17c82853f19d05',
      unpack: 'tar.gz',
      binPath: 'gleam'
    },
    'linux-x64': {
      url: 'https://github.com/gleam-lang/gleam/releases/download/v1.19.2/gleam-v1.19.2-x86_64-unknown-linux-musl.tar.gz',
      sha256: '2ba2afb66ca9f6dcc01a4a6e9169b6942963bad6483bec9571ddc078cfe6f41f',
      unpack: 'tar.gz',
      binPath: 'gleam'
    },
    'linux-arm64': {
      url: 'https://github.com/gleam-lang/gleam/releases/download/v1.19.2/gleam-v1.19.2-aarch64-unknown-linux-musl.tar.gz',
      sha256: 'd1d1a9d53f6b317c0563a4806873c8ccace54291ead023373728af379402d4f1',
      unpack: 'tar.gz',
      binPath: 'gleam'
    }
  },
  // nim v1.16.0
  'nim': {
    'darwin-arm64': {
      url: 'https://github.com/nim-lang/langserver/releases/download/v1.16.0/nimlangserver-macos-arm64.zip',
      sha256: '4a5e1392646dc881b413142dd6faebd0bf66745fb80a296429b05238a88d3355',
      unpack: 'zip',
      binPath: 'nimlangserver'
    },
    'darwin-x64': {
      url: 'https://github.com/nim-lang/langserver/releases/download/v1.16.0/nimlangserver-macos-amd64.zip',
      sha256: '27eab2159a6fbd8b0f2e0bef440210b2dae7a29ffd5cbf6eb3dcd6a9dfc1fdf9',
      unpack: 'zip',
      binPath: 'nimlangserver'
    },
    'linux-x64': {
      url: 'https://github.com/nim-lang/langserver/releases/download/v1.16.0/nimlangserver-linux-amd64.tar.gz',
      sha256: 'c12b4309410261fdc1e899c9953c1d17d959baef681d80fc0dba389c2f9026c7',
      unpack: 'tar.gz',
      binPath: 'nimlangserver'
    },
    'linux-arm64': {
      url: 'https://github.com/nim-lang/langserver/releases/download/v1.16.0/nimlangserver-linux-arm64.tar.gz',
      sha256: '024a8b3e6d8d1f7c35694048704754d3d660b520f9a0331822f5a579a964925e',
      unpack: 'tar.gz',
      binPath: 'nimlangserver'
    }
  },
  // terraform 0.39.0
  'terraform': {
    'darwin-arm64': {
      url: 'https://releases.hashicorp.com/terraform-ls/0.39.0/terraform-ls_0.39.0_darwin_arm64.zip',
      sha256: '6f80fe0b34af184175508f3d9135d8159f5dce4000d9b39540553eb1c267c54b',
      unpack: 'zip',
      binPath: 'terraform-ls'
    },
    'darwin-x64': {
      url: 'https://releases.hashicorp.com/terraform-ls/0.39.0/terraform-ls_0.39.0_darwin_amd64.zip',
      sha256: 'cc5bbc5b5a39d12d455c0d2b1e4b3a2c1f237d02d2cf819cf5252358f2d674de',
      unpack: 'zip',
      binPath: 'terraform-ls'
    },
    'linux-x64': {
      url: 'https://releases.hashicorp.com/terraform-ls/0.39.0/terraform-ls_0.39.0_linux_amd64.zip',
      sha256: '7750edc736845fd8c04ff0fc6332423c12d8275b358668c8c17e8aedc43ef971',
      unpack: 'zip',
      binPath: 'terraform-ls'
    },
    'linux-arm64': {
      url: 'https://releases.hashicorp.com/terraform-ls/0.39.0/terraform-ls_0.39.0_linux_arm64.zip',
      sha256: '62f32ea22cb78e5e5667ed638ad6e0fbde30ab59228d073c3c9bb249f89c7f5a',
      unpack: 'zip',
      binPath: 'terraform-ls'
    }
  },
  // d v0.7.6
  'd': {
    'darwin-x64': {
      url: 'https://github.com/Pure-D/serve-d/releases/download/v0.7.6/serve-d_0.7.6-osx-x86_64.tar.gz',
      sha256: 'a4fb43fd6f9f904a4aa38d6fa597764629fdd9d91e3e5213259a0b36de4c5337',
      unpack: 'tar.gz',
      binPath: 'serve-d'
    },
    'linux-x64': {
      url: 'https://github.com/Pure-D/serve-d/releases/download/v0.7.6/serve-d_0.7.6-linux-x86_64.tar.gz',
      sha256: 'be41a43f4545b57bf31cabecfe9f1bb92ede778565e75b72bb249e19ddac23c0',
      unpack: 'tar.gz',
      binPath: 'serve-d'
    }
  },
  // kotlin 1.3.13
  'kotlin': {
    'darwin-arm64': {
      url: 'https://github.com/fwcd/kotlin-language-server/releases/download/1.3.13/server.zip',
      sha256: '4fe7d71d087b307c7869036171bd9d8c6a4284cd7c25b89098b0a24eb2d9b6d2',
      unpack: 'zip',
      binPath: 'server/bin/kotlin-language-server'
    },
    'darwin-x64': {
      url: 'https://github.com/fwcd/kotlin-language-server/releases/download/1.3.13/server.zip',
      sha256: '4fe7d71d087b307c7869036171bd9d8c6a4284cd7c25b89098b0a24eb2d9b6d2',
      unpack: 'zip',
      binPath: 'server/bin/kotlin-language-server'
    },
    'linux-x64': {
      url: 'https://github.com/fwcd/kotlin-language-server/releases/download/1.3.13/server.zip',
      sha256: '4fe7d71d087b307c7869036171bd9d8c6a4284cd7c25b89098b0a24eb2d9b6d2',
      unpack: 'zip',
      binPath: 'server/bin/kotlin-language-server'
    },
    'linux-arm64': {
      url: 'https://github.com/fwcd/kotlin-language-server/releases/download/1.3.13/server.zip',
      sha256: '4fe7d71d087b307c7869036171bd9d8c6a4284cd7c25b89098b0a24eb2d9b6d2',
      unpack: 'zip',
      binPath: 'server/bin/kotlin-language-server'
    }
  }
} satisfies Record<string, Partial<Record<LspPlatform, LspDownloadAsset>>>

export const DOWNLOAD_ASSETS = ASSETS

/** 有产物的那些 id。known.ts 引用时拼错会被这个类型挡住。 */
export type DownloadAssetId = keyof typeof ASSETS
