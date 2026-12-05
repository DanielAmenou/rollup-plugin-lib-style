import path from "path"
import fs from "fs-extra"
import {rollup} from "rollup"
import {libStylePlugin} from "../src/index"

const TESTS_TEMP_DIR = path.join(__dirname, "temp-side-effects")
const OUTPUT_DIR = path.join(TESTS_TEMP_DIR, "dist")

afterEach(() => fs.remove(TESTS_TEMP_DIR))

const findFiles = (dir, ext) => {
  const results = []
  if (!fs.existsSync(dir)) return results
  for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
    const fullPath = path.join(dir, entry.name)
    if (entry.isDirectory()) results.push(...findFiles(fullPath, ext))
    else if (entry.name.endsWith(ext)) results.push(fullPath)
  }
  return results
}

const cssImportsOf = (code) => [...code.matchAll(/(?:\bimport|\brequire\()\s*(["'`])([^"'`]+\.css)\1/g)].map((m) => m[2]).sort()

// File names of the stylesheets a chunk imports, e.g. ["Button.css", "reset.css"].
const importedCss = (code) => cssImportsOf(code).map((specifier) => path.posix.basename(specifier))

// Every CSS import in every written JS file must point at a CSS file on disk.
const expectWrittenImportsResolve = (dir, expectedCount) => {
  const resolved = findFiles(dir, ".js").flatMap((file) => {
    const code = fs.readFileSync(file, "utf-8")
    expect(code).not.toContain("lib-style-asset")
    expect(code).not.toContain("@@_MAGIC_PATH_@@")
    return cssImportsOf(code).map((specifier) => path.resolve(path.dirname(file), specifier))
  })
  expect(resolved).toHaveLength(expectedCount)
  for (const cssFile of resolved) expect(fs.existsSync(cssFile)).toBe(true)
}

const writeFixture = (files) => {
  for (const [name, content] of Object.entries(files)) fs.outputFileSync(path.join(TESTS_TEMP_DIR, "src", name), content)
  return path.join(TESTS_TEMP_DIR, "src", "index.js")
}

// Two stylesheets imported only for their side effect, two through a class map.
const LIBRARY = {
  "index.js": `import "./tokens.global.scss"\nimport "./reset.css"\nexport {Button} from "./Button.js"\nexport {Card} from "./Card.js"\n`,
  "tokens.global.scss": `:root { --brand: #06c; }\n`,
  "reset.css": `.reset { margin: 0 }\n`,
  "Button.js": `import s from "./Button.scss"\nexport const Button = () => s.button\n`,
  "Button.scss": `.button { color: red }\n`,
  "Card.js": `import s from "./Card.css"\nexport const Card = () => s.card\n`,
  "Card.css": `.card { color: blue }\n`,
}
const LIBRARY_CSS = ["Button.css", "Card.css", "reset.css", "tokens.global.css"]

// What @rollup/plugin-node-resolve does with the "sideEffects" field of a
// package.json: the package's own files are resolved as side-effect free,
// except the ones the field lists.
const packageSideEffects = (hasSideEffects = () => false) => ({
  name: "package-side-effects",
  async resolveId(source, importer, options) {
    const resolved = await this.resolve(source, importer, {...options, skipSelf: true})
    if (!resolved || resolved.external) return resolved
    return {id: resolved.id, moduleSideEffects: hasSideEffects(resolved.id)}
  },
})

const build = async ({files = LIBRARY, pluginOptions, plugins = [], output, ...inputOptions} = {}) => {
  const bundle = await rollup({input: writeFixture(files), plugins: [...plugins, libStylePlugin(pluginOptions)], ...inputOptions})
  const result = await bundle.generate({format: "esm", ...output})
  await bundle.close()
  return result.output
}

describe("CSS imports are kept when modules are treated as side-effect free", () => {
  test.each([
    ["moduleSideEffects: false", {moduleSideEffects: false}],
    ['moduleSideEffects: "no-external"', {moduleSideEffects: "no-external"}],
    ["moduleSideEffects: [] (no module is listed)", {moduleSideEffects: []}],
    ["moduleSideEffects: () => false", {moduleSideEffects: () => false}],
    ['the "smallest" preset', "smallest"],
  ])("treeshake %s", async (_label, treeshake) => {
    const output = await build({treeshake})

    expect(importedCss(output[0].code)).toEqual(LIBRARY_CSS)
  })

  test.each([
    [`"sideEffects": false`, () => false],
    [`"sideEffects": ["**/*.css"], which the .scss sources don't match`, (id) => id.endsWith(".css")],
  ])("a package.json with %s", async (_label, hasSideEffects) => {
    const output = await build({plugins: [packageSideEffects(hasSideEffects)]})

    expect(importedCss(output[0].code)).toEqual(LIBRARY_CSS)
  })

  test("cjs output keeps the require() calls", async () => {
    const output = await build({treeshake: {moduleSideEffects: false}, output: {format: "cjs"}})

    expect(output[0].code).toContain("require(")
    expect(importedCss(output[0].code)).toEqual(LIBRARY_CSS)
  })

  test("preserveModules: every import is kept and resolves on disk", async () => {
    const bundle = await rollup({input: writeFixture(LIBRARY), plugins: [packageSideEffects(), libStylePlugin()], treeshake: {moduleSideEffects: "no-external"}})
    await bundle.write({format: "esm", dir: OUTPUT_DIR, preserveModules: true})
    await bundle.close()

    expectWrittenImportsResolve(OUTPUT_DIR, LIBRARY_CSS.length)
  })

  test("a stylesheet imported for its side effect from inside a component", async () => {
    const output = await build({
      files: {
        "index.js": `export {Button} from "./Button.js"\n`,
        "Button.js": `import "./extras.global.scss"\nimport s from "./Button.css"\nexport const Button = () => s.button\n`,
        "extras.global.scss": `.extra { outline: 1px solid }\n`,
        "Button.css": `.button { color: red }\n`,
      },
      plugins: [packageSideEffects()],
    })

    expect(importedCss(output[0].code)).toEqual(["Button.css", "extras.global.css"])
  })

  test("a lazily loaded chunk keeps its CSS import", async () => {
    const output = await build({
      files: {
        "index.js": `export const load = () => import("./lazy.js")\n`,
        "lazy.js": `import "./lazy.global.css"\nexport default 1\n`,
        "lazy.global.css": `.lazy { color: red }\n`,
      },
      treeshake: {moduleSideEffects: false},
    })

    const lazyChunk = output.find((file) => file.type === "chunk" && !file.isEntry)
    expect(importedCss(lazyChunk.code)).toEqual(["lazy.global.css"])
  })

  test.each([
    ["customPath", {customPath: "."}],
    ["customCSSInjectedPath", {customCSSInjectedPath: (cssFilePath) => cssFilePath}],
  ])("legacy mode (%s)", async (_option, pluginOptions) => {
    const output = await build({pluginOptions, treeshake: {moduleSideEffects: false}})

    expect(output[0].code).not.toContain("@@_MAGIC_PATH_@@")
    expect(importedCss(output[0].code)).toEqual(LIBRARY_CSS)
  })

  test("a rebuild from Rollup's cache keeps the imports", async () => {
    const options = () => ({input: writeFixture(LIBRARY), plugins: [packageSideEffects(), libStylePlugin()], treeshake: {moduleSideEffects: "no-external"}})
    const first = await rollup(options())
    const firstOutput = (await first.generate({format: "esm"})).output
    await first.close()

    const second = await rollup({...options(), cache: first.cache})
    const secondOutput = (await second.generate({format: "esm"})).output
    await second.close()

    expect(importedCss(secondOutput[0].code)).toEqual(LIBRARY_CSS)
    expect(secondOutput[0].code).toBe(firstOutput[0].code)
  })
})

describe("the placeholder is claimed before the plugin can flag it", () => {
  // Rollup asks the `external` option, and resolvers listed earlier, before the
  // plugin's resolveId. The placeholder then gets the build's default for
  // externals, so the import has to be kept another way.
  const SIDE_EFFECT_FREE_EXTERNALS = [
    ["moduleSideEffects: false", {moduleSideEffects: false}],
    ['moduleSideEffects: "no-external"', {moduleSideEffects: "no-external"}],
  ]
  const isBareSpecifier = (id) => !id.startsWith(".") && !path.isAbsolute(id)

  test.each(SIDE_EFFECT_FREE_EXTERNALS)("an `external` pattern that matches every bare specifier, treeshake %s", async (_label, treeshake) => {
    const output = await build({external: [/^[^./]/], treeshake})

    expect(output[0].code).not.toContain("lib-style-asset")
    expect(importedCss(output[0].code)).toEqual(LIBRARY_CSS)
  })

  test.each(SIDE_EFFECT_FREE_EXTERNALS)("legacy mode with an `external` function that matches every bare specifier, treeshake %s", async (_label, treeshake) => {
    const output = await build({pluginOptions: {customPath: "."}, external: isBareSpecifier, treeshake})

    expect(output[0].code).not.toContain("@@_MAGIC_PATH_@@")
    expect(importedCss(output[0].code)).toEqual(LIBRARY_CSS)
  })

  test("a resolver listed first that externalizes every bare specifier", async () => {
    const externalizeBareSpecifiers = {
      name: "externalize-bare-specifiers",
      resolveId: (source, importer) => (importer && isBareSpecifier(source) ? {id: source, external: true} : null),
    }
    const output = await build({plugins: [externalizeBareSpecifiers], treeshake: {moduleSideEffects: "no-external"}})

    expect(output[0].code).not.toContain("lib-style-asset")
    expect(importedCss(output[0].code)).toEqual(LIBRARY_CSS)
  })

  test("preserveModules: every import is kept and resolves on disk", async () => {
    const bundle = await rollup({input: writeFixture(LIBRARY), plugins: [libStylePlugin()], external: [/^[^./]/], treeshake: {moduleSideEffects: false}})
    await bundle.write({format: "esm", dir: OUTPUT_DIR, preserveModules: true})
    await bundle.close()

    expectWrittenImportsResolve(OUTPUT_DIR, LIBRARY_CSS.length)
  })

  test("a resolver that fails on the placeholder is reported under its own name", async () => {
    const failingResolver = {
      name: "failing-resolver",
      resolveId(source) {
        if (source.includes("lib-style-asset")) throw new Error("cannot resolve the placeholder")
        return null
      },
    }

    await expect(build({plugins: [failingResolver]})).rejects.toMatchObject({plugin: "failing-resolver", hook: "resolveId"})
  })
})

describe("tree-shaking still removes what is unused", () => {
  const UNUSED_COMPONENT = {
    "index.js": `import {Used} from "./Used.js"\nimport {Unused} from "./Unused.js"\nexport {Used}\n`,
    "Used.js": `import s from "./Used.css"\nexport const Used = () => s.used\n`,
    "Used.css": `.used { color: red }\n`,
    "Unused.js": `import s from "./Unused.css"\nexport const Unused = () => s.unused\n`,
    "Unused.css": `.unused { color: blue }\n`,
  }

  test.each([
    ["a side-effect-free package", {plugins: [packageSideEffects()]}],
    ["treeshake.moduleSideEffects: false", {treeshake: {moduleSideEffects: false}}],
    ["treeshake.moduleSideEffects: false and an `external` pattern that claims the placeholder", {treeshake: {moduleSideEffects: false}, external: [/^[^./]/]}],
  ])("%s: a component nothing uses is dropped together with its CSS import", async (_label, options) => {
    const output = await build({files: UNUSED_COMPONENT, ...options})

    expect(importedCss(output[0].code)).toEqual(["Used.css"])
    expect(output[0].code).not.toContain("unused_")
  })

  test.each([
    ["default settings", {}],
    ["an `external` pattern that claims the placeholder", {external: [/^[^./]/]}],
    ["treeshake.moduleSideEffects: false", {treeshake: {moduleSideEffects: false}}],
  ])("%s: the class map of a stylesheet imported only for its side effect is not bundled", async (_label, options) => {
    const output = await build(options)

    expect(importedCss(output[0].code)).toEqual(LIBRARY_CSS)
    // `.reset` is hashed to `reset_<hash>`; nothing reads it, so it must be gone.
    expect(output[0].code).not.toContain("reset_")
  })

  test("importCSS: false injects nothing and leaves the style modules alone", async () => {
    const output = await build({pluginOptions: {importCSS: false}, treeshake: {moduleSideEffects: false}})

    expect(output[0].code).not.toContain(".css")
    expect(output[0].code).not.toContain("reset_")
    expect(output[0].code).toContain("button_")
    expect(output.filter((file) => file.type === "asset")).toHaveLength(LIBRARY_CSS.length)
  })
})
