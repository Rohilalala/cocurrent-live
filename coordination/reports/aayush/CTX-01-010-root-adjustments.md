# Composite integration: root adjustments proposal (NOT committed on agent/aayush/w0)

Shared integration candidate: 8a2565aa25f4a8b9c8113a7747af6c4707df55d4
Context implementation overlaid: see CTX-01-010 headCommit

Root files are Aditya's. These two edits were made ONLY inside the temporary
composite worktree so this package could be built and tested. Exact diff:

```diff
diff --git a/pnpm-lock.yaml b/pnpm-lock.yaml
index e13df13..8ac18df 100644
--- a/pnpm-lock.yaml
+++ b/pnpm-lock.yaml
@@ -40,6 +40,12 @@ importers:
         specifier: 8.23.1
         version: 8.23.1

+  packages/context:
+    dependencies:
+      '@cocurrent/contracts':
+        specifier: workspace:*
+        version: link:../contracts
+
   packages/contracts:
     dependencies:
       ajv:
diff --git a/tsconfig.json b/tsconfig.json
index eff3c0b..839a248 100644
--- a/tsconfig.json
+++ b/tsconfig.json
@@ -1,4 +1,8 @@
 {
   "files": [],
-  "references": [{ "path": "./packages/contracts" }, { "path": "./apps/server" }]
+  "references": [
+    { "path": "./packages/contracts" },
+    { "path": "./apps/server" },
+    { "path": "./packages/context" }
+  ]
 }
```

Note: trailing whitespace on diff context lines was stripped so `git diff --check`
passes on this note; the lockfile content itself is unchanged.
