// Bridge contract fragment: the `ipLookup` namespace of window.api. See ./index.ts.
//
// IP 归属查询 —— 草稿纸工具菜单里「归属地查询」那一条。**这是唯一一个会把用户选中的内容
// 发去第三方服务的草稿工具**,所以特意单开一层薄薄的 IPC(而不是直接在渲染层 fetch):
// CSP 是 `connect-src 'self'`(见 main/index.ts),渲染层压根发不出外部请求,只能主进程代发。
//
// 私有/保留地址(10.0.0.0/8、192.168.0.0/16 等)在渲染层(scratch-tools.ts 的 reservedV4Name)
// 就地判掉,根本不会走到这条 IPC —— 只有「像是公网地址」的 IP 才会问到这里、发去第三方。

export interface IpLookupApi {
  /**
   * 查一个公网 IP 的地理位置/运营商。数据源是 ipwho.is(免费、不用 key、走 HTTPS)。
   * 失败(不是合法 IP、查不到、网络错、对方限流)一律归一成 `ok:false` + 人话 error,
   * 不透出 ipwho.is 自己的错误措辞。
   */
  lookup: (ip: string) => Promise<{ ok: true; value: string } | { ok: false; error: string }>
}
