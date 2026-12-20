/**
 * t24：@deepseek-ai/schemastery 的最小替身（只在测试进程里用）。
 *
 * 为什么需要：lib/index.js 第 14 行 `import z from '@deepseek-ai/schemastery'`，
 * 这是**宿主 DSH 自带**的包 —— 插件的 node_modules 里没有它，运行时由 DSH 解析。
 * 所以直接用裸 node 跑 `import('../lib/index.js')` 会 ERR_MODULE_NOT_FOUND，
 * 这正是「全仓没有测试 import lib/index.js」的原因之一。
 *
 * 本替身只做一件事：让模块作用域里 `z.object({...}).default().description()`
 * 这类链式调用不炸。它不校验、不赋默认值 —— 本测试根本不走 Config 校验
 * （apply() 直接吃手写的 config 对象），schema 在这里纯属模块加载期产物。
 */

/** 万能 schema：可调用（z.object(patch) → schema）、可链式（.default()/.description()…）。 */
function universal(name = 'schema') {
  const fn = function schemaStub() { return undefined }
  return new Proxy(fn, {
    // then/get 之类的探测不能被当成 schema 方法，否则 await 会把 proxy 当 thenable
    get(_target, prop) {
      if (prop === 'then') return undefined
      if (prop === Symbol.toPrimitive) return () => ''
      if (prop === 'toString' || prop === 'valueOf') return () => ''
      if (prop === 'name') return name
      if (prop === Symbol.iterator) return undefined
      return (..._args) => universal(typeof prop === 'string' ? prop : name)
    },
    apply() { return universal(name) },
    construct() { return {} }
  })
}

const schemastery = universal('z')

export default schemastery
