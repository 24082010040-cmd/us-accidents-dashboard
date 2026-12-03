const assert = require("node:assert/strict")
const { test } = require("node:test")
const fs = require("node:fs")
const Module = require("node:module")
const path = require("node:path")
const ts = require("typescript")

const root = path.resolve(__dirname, "..", "..")
let userResult = { data: { user: { id: "verified-user" } }, error: null }
let userFailure = null
let configuredAdminIds = "11111111-1111-4111-8111-111111111111"

class RedirectSignal extends Error {
  constructor(destination) {
    super(destination)
    this.destination = destination
  }
}

function loadTypeScript(filePath, moduleName, stubs) {
  const output = ts.transpileModule(fs.readFileSync(filePath, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
  }).outputText
  const compiledPath = path.join(__dirname, `${moduleName}-under-test.cjs`)
  const loaded = new Module(compiledPath, module)
  loaded.filename = compiledPath
  loaded.paths = Module._nodeModulePaths(__dirname)
  const originalLoad = Module._load
  Module._load = function (request, parent, isMain) {
    if (Object.prototype.hasOwnProperty.call(stubs, request)) return stubs[request]
    return originalLoad.call(this, request, parent, isMain)
  }
  try {
    loaded._compile(output, compiledPath)
  } finally {
    Module._load = originalLoad
  }
  return loaded.exports
}

const layout = loadTypeScript(path.join(root, "app", "dashboard", "layout.tsx"), "dashboard-layout", {
  "next/navigation": { redirect(destination) { throw new RedirectSignal(destination) } },
  "@/lib/supabase/server": {
    async createSupabaseServerClient() {
      return { auth: { async getUser() {
        if (userFailure) throw userFailure
        return userResult
      } } }
    },
  },
})

const authorization = loadTypeScript(path.join(root, "lib", "etl", "server", "authorization.ts"), "etl-authorization", {
  "server-only": {},
  "@/lib/supabase/server": {
    async createSupabaseServerClient() {
      return { auth: { async getUser() {
        if (userFailure) throw userFailure
        return userResult
      } } }
    },
  },
})

test("dashboard layout redirects missing, invalid, and unverifiable Supabase sessions to login", async () => {
  const protectedChild = { type: "protected-dashboard" }

  userResult = { data: { user: null }, error: null }
  await assert.rejects(layout.default({ children: protectedChild }), (error) => {
    assert.ok(error instanceof RedirectSignal)
    assert.equal(error.destination, "/")
    return true
  })

  userResult = { data: { user: null }, error: new Error("invalid session") }
  await assert.rejects(layout.default({ children: protectedChild }), RedirectSignal)

  userFailure = new Error("identity check unavailable")
  await assert.rejects(layout.default({ children: protectedChild }), RedirectSignal)
  userFailure = null
})

test("a verified Supabase user can render the dashboard without receiving ETL admin authority", async () => {
  const protectedChild = { type: "protected-dashboard" }
  userResult = { data: { user: { id: "ordinary-user" } }, error: null }
  assert.equal(await layout.default({ children: protectedChild }), protectedChild)

  configuredAdminIds = process.env.ETL_ADMIN_USER_IDS
  process.env.ETL_ADMIN_USER_IDS = "11111111-1111-4111-8111-111111111111"
  try {
    await assert.rejects(authorization.requireEtlAdmin(), (error) => {
      assert.equal(error.status, 403)
      return true
    })

    userResult = { data: { user: { id: "11111111-1111-4111-8111-111111111111" } }, error: null }
    assert.equal((await authorization.requireEtlAdmin()).id, "11111111-1111-4111-8111-111111111111")
  } finally {
    if (configuredAdminIds === undefined) delete process.env.ETL_ADMIN_USER_IDS
    else process.env.ETL_ADMIN_USER_IDS = configuredAdminIds
  }
})

test("login uses Supabase Auth only and contains no demo or public-dashboard bypass", () => {
  const source = fs.readFileSync(path.join(root, "components", "dashboard", "login-form.tsx"), "utf8")
  assert.match(source, /supabase\.auth\.signInWithPassword\(/)
  assert.doesNotMatch(source, /admin123|Demo Username|Demo Password|browse the public dashboard|href="\/dashboard"/i)
  assert.doesNotMatch(source, /signUp\(/)
})

test("logout invokes local Supabase signOut before replacing history with login", () => {
  const shell = fs.readFileSync(path.join(root, "components", "dashboard", "dashboard-shell.tsx"), "utf8")
  const proxy = fs.readFileSync(path.join(root, "proxy.ts"), "utf8")
  assert.match(shell, /supabase\.auth\.signOut\(\{\s*scope: "local"\s*\}\)/)
  assert.match(shell, /window\.location\.replace\("\/"\)/)
  assert.match(proxy, /Cache-Control", "private, no-store, max-age=0/)
})
