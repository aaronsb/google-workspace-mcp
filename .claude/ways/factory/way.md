---
description: Service factory manifest expansion, patch development, operation coverage
vocabulary: manifest operation patch formatter service factory coverage descriptor yaml generator handler hooks custom hydration schema defaults lint discover curate
pattern: manifest|patch\.ts|factory|coverage
files: src/factory/|src/services/
---
# Service Factory Development

The MCP server uses a three-layer factory architecture (ADR-300). Understanding the layers matters for expanding coverage.

## Architecture

```
src/factory/manifest/*.yaml → generator.ts → MCP tool schemas + handlers
                                  ↑
                            patches (optional per-service hooks)
```

- **Manifest** (`src/factory/manifest/<service>.yaml`) — one file per service (ADR-304), each file's root being that service's definition: operations, params, defaults
- **Generator** (`src/factory/generator.ts`) — `loadManifest()` enumerates the manifest directory and produces schemas + handlers
- **Patches** (`src/services/{service}/patch.ts`) — domain-specific hooks for formatting, hydration, custom logic
- **Registry** (`src/factory/registry.ts`) — shared singleton, imported by handler.ts and tools.ts

## Adding a New Operation (YAML only)

Most operations need only a manifest entry. Add under the `operations:` block in `src/factory/manifest/<service>.yaml`:

```yaml
operationName:
  type: list | detail | action
  description: "what it does"
  resource: resource.method       # the Google method, as named in the generated descriptor
  params:
    paramName:
      type: string | number | boolean
      description: "what this param is"
      required: true              # optional
      maps_to: apiParamName       # optional, if API name differs
      default: value              # optional
  defaults:                       # merged into the request's params
    fixedParam: value
```

A `resource` naming a method Google does not publish is a compile error: method names are generated into a TypeScript union from `src/google/descriptor.json`.

Run `make manifest-lint` to validate, then `npm test` to verify.

## Adding a Patch Formatter

When default formatting isn't enough, add a case to the service patch's format hook:

```typescript
// src/services/{service}/patch.ts
formatList: (data: unknown, ctx: PatchContext) => {
  switch (ctx.operation) {
    case 'newOperation':
      return formatNewThing(data);  // your formatter
    default:
      return formatExistingThing(data);
  }
},
```

## When You Need a Custom Handler

Use `customHandlers` when the operation doesn't fit the generic pattern:
- It builds a request body the manifest cannot express (e.g. `modify`)
- It chains several calls (e.g. search hydration, `getFullTranscript`)
- It needs a preview before a standing-effect write (ADR-309)

```typescript
customHandlers: {
  operationName: async (params, account) => {
    // Full control — call the Google client, format the response
    return { text: '...', refs: { ... } };
  },
},
```

## Make Targets

| Command | Purpose |
|---------|---------|
| `make manifest-lint` | Validate manifest structure, count operations |
| `make coverage` | Print the coverage table, every uncovered method, and parameter gaps in covered operations |
| `make coverage-update` | Write that result to `coverage-baseline.json` |
| `npm run check-descriptor` | Fail if `src/google/descriptor.json` is stale against Google's Discovery documents (`npm run generate-descriptor` regenerates it) |
| `make test` | Run unit tests (includes factory + patch coverage) |
| `make build` | Compile + copy `src/factory/manifest/` to `build/factory/manifest/` |
| Adding a new service | Drop a new `src/factory/manifest/<service>.yaml` — the loader picks it up; no generator change |

## Patch Coverage

The `patch-coverage.test.ts` test reports which operations have custom formatting vs defaults. Run `npx vitest run src/__tests__/factory/patch-coverage.test.ts --reporter=verbose` to see the breakdown. When adding operations, check if they need custom formatting — action types usually don't, list/detail types often do.

## Discovery Workflow

```bash
make coverage                    # find the uncovered method (or browse docs/api-surface.md)
# Add an entry naming it under src/factory/manifest/<service>.yaml
# Curate: description, defaults, param mappings
make manifest-lint               # validate
make test                        # verify
make coverage-update             # record the new coverage
# Optionally add a patch formatter if defaults aren't good enough
```
