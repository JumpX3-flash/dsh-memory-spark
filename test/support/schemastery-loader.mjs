/**
 * t24：模块解析钩子 —— 把宿主提供的 @deepseek-ai/schemastery 指到 test/support/schemastery-stub.mjs。
 *
 * 用法（test/archive-gate.test.mjs 顶部，必须在 import lib/index.js 之前）：
 *   register('./support/schemastery-loader.mjs', import.meta.url)
 *
 * 只在**测试进程**里生效：不往插件 node_modules 塞假包，宿主/其它测试解析行为不变。
 */

export async function resolve(specifier, context, nextResolve) {
  if (specifier === '@deepseek-ai/schemastery') {
    return {
      url: new URL('./schemastery-stub.mjs', import.meta.url).href,
      shortCircuit: true
    }
  }
  return nextResolve(specifier, context)
}
