// 手机 op 失败时,哪句话可以原样发回手机。
//
// `phone-server` 的命令通道原来对**所有**失败一律回「这个操作没能完成。」—— 理由是异常原文
// 可能带着路径/内部结构(`ENOENT: no such file or directory, open '/Users/…'`),不该过网。
// 那条理由是对的,但一刀切的代价是 `phone-ops.ts` 里七十多句专门写给人看的话(「这个项目里
// 找不到这个文件。」「这是会议,时间要改得去源头改。」)**一句都没到过手机**:
// iOS 上点一个文件打不开,横幅永远是同一句,看不出是文件没了、引擎断了还是根本不该点。
//
// 所以分开:`phone-ops.ts` 里**自己写的那些话**用 `OpRefusal` 抛,服务端只把这一类原样回;
// 别的异常(下游模块冒上来的 fs/网络错误)仍然换成兜底那句。判据是"谁写的这句话",
// 不是"这句话长什么样"—— 按内容猜(含不含 `/`、是不是中文)迟早会放过一句带路径的。
//
// ⚠️ 这个文件**不许 import 任何东西**:phone-server 刻意不引 electron/fs-ipc(见它文件头),
//    这里是它和 phone-ops 之间唯一共享的一小块。

/** 写给人看、可以原样发回手机的拒绝。只在 `phone-ops.ts` 和它背后的 `phone-chat.ts` 里用。 */
export class OpRefusal extends Error {
  override readonly name = 'OpRefusal'
}

/** 兜底那句。异常不是 `OpRefusal` 时手机上看到的就是它。 */
export const OP_FAILED = '这个操作没能完成。'

/** 一个 op 抛出来的东西 → 发回手机的那句话。 */
export function opErrorText(err: unknown): string {
  return err instanceof OpRefusal && err.message ? err.message : OP_FAILED
}
