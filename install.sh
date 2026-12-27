#!/usr/bin/env bash
# Install or uninstall Daybreak for DSH (daybreak-for-dsh) in a DSH profile.
# Supports custom DSH_HOME, multiple profiles, symlink/copy modes, atomic commits,
# seamless migration from legacy dsh-immersive-companion, rollback on partial failure,
# and preserving user data on upgrade and uninstall.
set -euo pipefail

NAME="daybreak-for-dsh"
LEGACY_NAME="dsh-immersive-companion"
PROFILE="desktop"
PROFILE_DIR_OVERRIDE=""
MODE="symlink"
FORCE=0
UNINSTALL=0

usage() {
  cat <<'EOF'
Usage: ./install.sh [OPTIONS]

Install or uninstall Daybreak for DSH (daybreak-for-dsh) into a DSH profile.
Automatically migrates a managed legacy dsh-immersive-companion install in the
same profile while preserving $DSH_HOME/storages/immersive-companion/.

Options:
  --profile <name>       Target profile under $DSH_HOME/profiles/<name> (default: desktop)
  --profile-dir <path>   Explicit target profile directory (overrides --profile)
  --mode <symlink|copy>  Install mode: symlink (dev link) or copy (standalone) (default: symlink)
  --force                Allow replacing an existing unmanaged directory or external symlink
  --uninstall            Remove plugin link/copy and profile entries (keeps user storages intact)
  -h, --help             Show this help message

Environment:
  DSH_HOME               DSH root directory (default: $HOME/.dsh)
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --profile)
      if [[ $# -lt 2 ]]; then
        echo "错误：--profile 需要一个参数。" >&2
        exit 2
      fi
      PROFILE="$2"
      shift 2
      ;;
    --profile=*)
      PROFILE="${1#*=}"
      shift
      ;;
    --profile-dir)
      if [[ $# -lt 2 ]]; then
        echo "错误：--profile-dir 需要一个路径参数。" >&2
        exit 2
      fi
      if [[ -z "$2" ]]; then
        echo "错误：--profile-dir 不能为空。" >&2
        exit 2
      fi
      PROFILE_DIR_OVERRIDE="$2"
      shift 2
      ;;
    --profile-dir=*)
      PROFILE_DIR_OVERRIDE="${1#*=}"
      if [[ -z "$PROFILE_DIR_OVERRIDE" ]]; then
        echo "错误：--profile-dir 不能为空。" >&2
        exit 2
      fi
      shift
      ;;
    --mode)
      if [[ $# -lt 2 ]]; then
        echo "错误：--mode 需要 symlink 或 copy。" >&2
        exit 2
      fi
      MODE="$2"
      shift 2
      ;;
    --mode=*)
      MODE="${1#*=}"
      shift
      ;;
    --force)
      FORCE=1
      shift
      ;;
    --uninstall)
      UNINSTALL=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "未知参数: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

case "$MODE" in
  symlink|copy) ;;
  *)
    echo "错误：不支持的 --mode 值 '$MODE'，仅支持 symlink 或 copy。" >&2
    exit 2
    ;;
esac

DSH_ROOT="${DSH_HOME:-$HOME/.dsh}"

if [[ -n "$PROFILE_DIR_OVERRIDE" ]]; then
  PROFILE_DIR="$PROFILE_DIR_OVERRIDE"
else
  case "$PROFILE" in
    ""|*/*|*\\*|.|..)
      echo "错误：无效的 profile 名称 '$PROFILE'。" >&2
      exit 2
      ;;
  esac
  PROFILE_DIR="$DSH_ROOT/profiles/$PROFILE"
fi

if command -v node >/dev/null 2>&1; then
  JSON_TOOL="node"
elif command -v python3 >/dev/null 2>&1; then
  JSON_TOOL="python3"
else
  echo "错误：未在 PATH 中找到 node 或 python3，无法安全读写 profile package.json。" >&2
  exit 1
fi

PLUGIN_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
PLUGIN_PKG="$PLUGIN_DIR/package.json"

if [[ ! -f "$PLUGIN_PKG" ]]; then
  echo "错误：未找到插件 package.json: $PLUGIN_PKG" >&2
  exit 1
fi

run_json_helper() {
  local action="$1"
  shift
  if [[ "$JSON_TOOL" == "node" ]]; then
    node -e '
const fs = require("node:fs");
const path = require("node:path");

const action = process.argv[1];
const args = process.argv.slice(2);

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function readJsonObject(filePath, label) {
  let raw;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch (err) {
    throw new Error(`无法读取 ${label} (${filePath}): ${err.message}`);
  }
  let data;
  try {
    data = JSON.parse(raw);
  } catch (err) {
    throw new Error(`${label} JSON 格式无效 (${filePath}): ${err.message}`);
  }
  if (!isPlainObject(data)) {
    throw new Error(`${label} 根节点必须是 JSON 对象 (${filePath})`);
  }
  return data;
}

function validateProfileObject(data, filePath) {
  if (data.dependencies !== undefined && !isPlainObject(data.dependencies)) {
    throw new Error(`profile package.json 的 dependencies 必须是对象 (${filePath})`);
  }
  if (data.dsh !== undefined) {
    if (!isPlainObject(data.dsh)) {
      throw new Error(`profile package.json 的 dsh 字段必须是对象 (${filePath})`);
    }
    if (data.dsh.profile !== undefined) {
      if (!isPlainObject(data.dsh.profile)) {
        throw new Error(`profile package.json 的 dsh.profile 必须是对象 (${filePath})`);
      }
      if (data.dsh.profile.bundles !== undefined && !Array.isArray(data.dsh.profile.bundles)) {
        throw new Error(`profile package.json 的 dsh.profile.bundles 必须是数组 (${filePath})`);
      }
    }
  }
}

function realpathSafe(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function describeDepConflict(dep) {
  if (typeof dep !== "string") return "invalid dependency value type";
  if (dep.startsWith("file:")) {
    return dep.slice(5).trim().length > 0 ? "external file target" : "empty file target";
  }
  return "external registry or VCS spec";
}

function checkInstallDepConflict(dep, pkgName, pkgPath, pluginDir, linkPath, linkState, isLegacy) {
  let matchesOwn = false;
  if (typeof dep === "string" && dep.startsWith("file:")) {
    const rawTarget = dep.slice(5);
    if (rawTarget.trim().length > 0) {
      const resolved = path.resolve(path.dirname(pkgPath), rawTarget);
      const realTarget = realpathSafe(resolved);
      const realPlugin = realpathSafe(pluginDir);
      const realLink = realpathSafe(linkPath);
      if (dep === `file:${pluginDir}` || realTarget === realPlugin) {
        matchesOwn = true;
      } else if (linkState === "own_copy" && realTarget === realLink) {
        matchesOwn = true;
      }
    }
  }
  if (!matchesOwn) {
    const conflictKind = describeDepConflict(dep);
    const label = isLegacy ? "Existing legacy dependency entry" : "Existing dependency entry";
    throw new Error(
      `${label} for "${pkgName}" points to a conflicting target (${conflictKind}); pass --force to replace.`,
    );
  }
}

function checkUninstallDepConflict(dep, pkgName, pkgPath, pluginDir, linkPath, linkState) {
  if (typeof dep === "string" && dep.startsWith("file:")) {
    const rawTarget = dep.slice(5);
    if (rawTarget.trim().length === 0) {
      throw new Error(
        `Existing dependency entry for "${pkgName}" points to a conflicting target (empty file target); pass --force to uninstall.`,
      );
    }
    const resolved = path.resolve(path.dirname(pkgPath), rawTarget);
    const realTarget = realpathSafe(resolved);
    const realPlugin = realpathSafe(pluginDir);
    const realLink = realpathSafe(linkPath);
    if (realTarget !== realPlugin && realTarget !== realLink && (fs.existsSync(resolved) || linkState !== "none")) {
      throw new Error(
        `Existing dependency entry for "${pkgName}" points to a conflicting target (external file target); pass --force to uninstall.`,
      );
    }
  } else {
    const conflictKind = describeDepConflict(dep);
    throw new Error(
      `Existing dependency entry for "${pkgName}" points to a conflicting target (${conflictKind}); pass --force to uninstall.`,
    );
  }
}

function writeAtomicTemp(tmpPath, data, sourcePath) {
  const text = JSON.stringify(data, null, 2) + "\n";
  fs.writeFileSync(tmpPath, text, "utf8");
  const mode = fs.statSync(sourcePath).mode & 0o777;
  fs.chmodSync(tmpPath, mode);
  const check = JSON.parse(fs.readFileSync(tmpPath, "utf8"));
  if (!isPlainObject(check)) {
    throw new Error("暂存 JSON 校验失败");
  }
}

const REQUIRED_RUNTIME_FILES = [
  "lib/index.js",
  "lib/client.js",
  "lib/mempipe-worker.py",
  "lib/mempipe/LICENSE-APACHE-2.0.txt",
  "lib/mempipe/NOTICE.md",
  "lib/mempipe/adapter.py",
  "lib/mempipe/agent.py",
  "lib/mempipe/baseline.py",
  "lib/mempipe/engine.py",
  "lib/mempipe/fact_governance.py",
  "lib/mempipe/mempipe.py",
  "lib/mempipe/migrator.py",
  "lib/mempipe/retrieval.py",
  "lib/mempipe/search_index.py",
  "lib/mempipe/templates/stage_one_input_v2.md",
  "lib/mempipe/templates/stage_one_system_v2.md",
  "lib/mempipe/templates/consolidation_v2.md",
  "lib/openui-schema.json",
  "lib/prompt.txt",
  "scripts/rollback-to-v022.mjs",
  "cordis.patch.yml",
  "locale/zh.json",
  "locale/en.json",
  "LICENSE",
];

function assertReadableNonEmptyFile(filePath, label) {
  let st;
  try {
    st = fs.statSync(filePath);
  } catch (err) {
    throw new Error(`缺少插件运行文件 ${label} (${filePath}): ${err.message}`);
  }
  if (!st.isFile()) {
    throw new Error(`插件运行文件 ${label} 不是常规文件 (${filePath})`);
  }
  if (st.size <= 0) {
    throw new Error(`插件运行文件 ${label} 为空文件 (${filePath})`);
  }
  try {
    fs.accessSync(filePath, fs.constants.R_OK);
    const fd = fs.openSync(filePath, "r");
    try {
      const buf = Buffer.alloc(1);
      if (fs.readSync(fd, buf, 0, 1, 0) < 1) {
        throw new Error("读取字节数为 0");
      }
    } finally {
      fs.closeSync(fd);
    }
  } catch (err) {
    throw new Error(`插件运行文件 ${label} 不可读 (${filePath}): ${err.message}`);
  }
}

function validatePluginRuntimeFiles(pluginDir) {
  for (const rel of REQUIRED_RUNTIME_FILES) {
    assertReadableNonEmptyFile(path.join(pluginDir, rel), rel);
  }
}

function shouldSkipMempipeEntry(name) {
  if (name === "__pycache__" || name === ".git" || name === ".DS_Store") return true;
  if (name.startsWith("home") || name.startsWith("tmp")) return true;
  if (name.endsWith(".pyc") || name.endsWith(".pyo") || name.endsWith(".pyd")) return true;
  if (name.includes(".sqlite")) return true;
  return false;
}

function copyDirFiltered(src, dst, filterFn) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (filterFn && filterFn(entry.name)) continue;
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (entry.isDirectory()) {
      copyDirFiltered(s, d, filterFn);
    } else if (entry.isFile()) {
      fs.copyFileSync(s, d);
    } else if (entry.isSymbolicLink()) {
      let st = null;
      try {
        st = fs.statSync(s);
      } catch {
        st = null;
      }
      if (st && st.isFile()) {
        fs.copyFileSync(s, d);
      }
    }
  }
}

try {
  if (action === "validate-plugin") {
    const [pluginPkgPath, expectedName, uninstallFlag] = args;
    assertReadableNonEmptyFile(pluginPkgPath, "package.json");
    const data = readJsonObject(pluginPkgPath, "插件 package.json");
    if (data.name !== expectedName) {
      throw new Error(`插件 package.json name 应为 ${expectedName}，实际为 ${String(data.name)}`);
    }
    if (uninstallFlag !== "1") {
      validatePluginRuntimeFiles(path.dirname(pluginPkgPath));
    }
  } else if (action === "realpath") {
    console.log(realpathSafe(args[0]));
  } else if (action === "readlink-resolved") {
    const linkPath = args[0];
    try {
      console.log(fs.realpathSync(linkPath));
    } catch {
      const target = fs.readlinkSync(linkPath);
      console.log(path.resolve(path.dirname(linkPath), target));
    }
  } else if (action === "prepare-install") {
    const [
      pkgPath,
      tmpPath,
      name,
      depSpec,
      pluginDir,
      linkPath,
      linkState,
      legacyName,
      legacyLinkPath,
      legacyLinkState,
      forceStr,
    ] = args;
    const force = forceStr === "1";
    const data = readJsonObject(pkgPath, "profile package.json");
    validateProfileObject(data, pkgPath);
    const hasDep = Boolean(data.dependencies && Object.prototype.hasOwnProperty.call(data.dependencies, name));
    const currentDep = hasDep ? data.dependencies[name] : undefined;
    const hasLegacyDep = Boolean(
      legacyName && data.dependencies && Object.prototype.hasOwnProperty.call(data.dependencies, legacyName),
    );
    const currentLegacyDep = hasLegacyDep ? data.dependencies[legacyName] : undefined;

    if (hasDep && !force) {
      checkInstallDepConflict(currentDep, name, pkgPath, pluginDir, linkPath, linkState, false);
    }
    if (hasLegacyDep && !force) {
      checkInstallDepConflict(currentLegacyDep, legacyName, pkgPath, pluginDir, legacyLinkPath, legacyLinkState, true);
    }

    const currentBundles = data.dsh && data.dsh.profile && data.dsh.profile.bundles;
    const hasBundle = Array.isArray(currentBundles) && currentBundles.includes(name);
    const hasLegacyBundle = Boolean(legacyName && Array.isArray(currentBundles) && currentBundles.includes(legacyName));
    if (currentDep === depSpec && hasBundle && !hasLegacyDep && !hasLegacyBundle) {
      console.log("UNCHANGED");
    } else {
      if (!data.dependencies) data.dependencies = {};
      if (hasLegacyDep) delete data.dependencies[legacyName];
      data.dependencies[name] = depSpec;
      if (!data.dsh) data.dsh = {};
      if (!data.dsh.profile) data.dsh.profile = {};
      if (!data.dsh.profile.bundles) data.dsh.profile.bundles = [];
      if (hasLegacyBundle) {
        data.dsh.profile.bundles = data.dsh.profile.bundles.filter((b) => b !== legacyName);
      }
      if (!data.dsh.profile.bundles.includes(name)) {
        data.dsh.profile.bundles.push(name);
      }
      writeAtomicTemp(tmpPath, data, pkgPath);
      console.log(hasLegacyDep || hasLegacyBundle ? "MIGRATED" : "CHANGED");
    }
  } else if (action === "prepare-uninstall") {
    const [
      pkgPath,
      tmpPath,
      name,
      pluginDir,
      linkPath,
      linkState,
      legacyName,
      legacyLinkPath,
      legacyLinkState,
      forceStr,
    ] = args;
    const force = forceStr === "1";
    const data = readJsonObject(pkgPath, "profile package.json");
    validateProfileObject(data, pkgPath);

    const hasDep = Boolean(data.dependencies && Object.prototype.hasOwnProperty.call(data.dependencies, name));
    const currentDep = hasDep ? data.dependencies[name] : undefined;
    const hasLegacyDep = Boolean(
      legacyName && data.dependencies && Object.prototype.hasOwnProperty.call(data.dependencies, legacyName),
    );
    const currentLegacyDep = hasLegacyDep ? data.dependencies[legacyName] : undefined;
    const bundles = data.dsh && data.dsh.profile && data.dsh.profile.bundles;
    const hasBundle = Array.isArray(bundles) && bundles.includes(name);
    const hasLegacyBundle = Boolean(legacyName && Array.isArray(bundles) && bundles.includes(legacyName));

    if (hasDep && !force) {
      checkUninstallDepConflict(currentDep, name, pkgPath, pluginDir, linkPath, linkState);
    }
    if (hasLegacyDep && !force) {
      checkUninstallDepConflict(currentLegacyDep, legacyName, pkgPath, pluginDir, legacyLinkPath, legacyLinkState);
    }

    if (!hasDep && !hasBundle && !hasLegacyDep && !hasLegacyBundle) {
      console.log("UNCHANGED");
    } else {
      if (hasDep) delete data.dependencies[name];
      if (hasLegacyDep) delete data.dependencies[legacyName];
      if (hasBundle || hasLegacyBundle) {
        data.dsh.profile.bundles = bundles.filter((b) => b !== name && b !== legacyName);
      }
      writeAtomicTemp(tmpPath, data, pkgPath);
      console.log("CHANGED");
    }
  } else if (action === "copy-plugin") {
    const [srcDir, dstDir, name] = args;
    const pkgPath = path.join(srcDir, "package.json");
    assertReadableNonEmptyFile(pkgPath, "package.json");
    const pkgData = readJsonObject(pkgPath, "插件 package.json");
    validatePluginRuntimeFiles(srcDir);

    fs.copyFileSync(pkgPath, path.join(dstDir, "package.json"));
    for (const file of ["cordis.patch.yml", "LICENSE"]) {
      const s = path.join(srcDir, file);
      assertReadableNonEmptyFile(s, file);
      fs.copyFileSync(s, path.join(dstDir, file));
    }
    for (const file of ["README.md", "README.en.md"]) {
      const s = path.join(srcDir, file);
      if (fs.existsSync(s) && fs.statSync(s).isFile()) {
        fs.copyFileSync(s, path.join(dstDir, file));
      }
    }
    const localeSrc = path.join(srcDir, "locale");
    if (!fs.existsSync(localeSrc) || !fs.statSync(localeSrc).isDirectory()) {
      throw new Error(`缺少插件 locale 目录 (${localeSrc})`);
    }
    copyDirFiltered(localeSrc, path.join(dstDir, "locale"), (entryName) => entryName === ".DS_Store");

    const libSrc = path.join(srcDir, "lib");
    if (!fs.existsSync(libSrc) || !fs.statSync(libSrc).isDirectory()) {
      throw new Error(`缺少插件 lib 目录 (${libSrc})`);
    }
    const libDst = path.join(dstDir, "lib");
    fs.mkdirSync(libDst, { recursive: true });
    for (const file of ["index.js", "client.js", "openui-schema.json", "prompt.txt", "mempipe-worker.py"]) {
      const s = path.join(libSrc, file);
      assertReadableNonEmptyFile(s, `lib/${file}`);
      fs.copyFileSync(s, path.join(libDst, file));
    }
    const mempipeSrc = path.join(libSrc, "mempipe");
    if (!fs.existsSync(mempipeSrc) || !fs.statSync(mempipeSrc).isDirectory()) {
      throw new Error(`缺少插件 lib/mempipe 目录 (${mempipeSrc})`);
    }
    copyDirFiltered(mempipeSrc, path.join(libDst, "mempipe"), shouldSkipMempipeEntry);
    const assetsSrc = path.join(libSrc, "assets");
    if (fs.existsSync(assetsSrc) && fs.statSync(assetsSrc).isDirectory()) {
      copyDirFiltered(assetsSrc, path.join(libDst, "assets"), (entryName) => entryName === ".DS_Store");
    }
    const scriptsSrc = path.join(srcDir, "scripts");
    if (fs.existsSync(scriptsSrc) && fs.statSync(scriptsSrc).isDirectory()) {
      const scriptsDst = path.join(dstDir, "scripts");
      fs.mkdirSync(scriptsDst, { recursive: true });
      const rb = path.join(scriptsSrc, "rollback-to-v022.mjs");
      assertReadableNonEmptyFile(rb, "scripts/rollback-to-v022.mjs");
      fs.copyFileSync(rb, path.join(scriptsDst, "rollback-to-v022.mjs"));
    }
    validatePluginRuntimeFiles(dstDir);
    const marker = {
      mode: "copy",
      name,
      version: typeof pkgData.version === "string" ? pkgData.version : "0.0.0",
      installedAt: new Date().toISOString(),
    };
    fs.writeFileSync(path.join(dstDir, ".daybreak-install.json"), JSON.stringify(marker, null, 2) + "\n", "utf8");
  } else {
    throw new Error(`Unknown helper action: ${action}`);
  }
} catch (err) {
  console.error("错误：" + err.message);
  process.exit(1);
}
' "$action" "$@"
  else
    python3 - "$action" "$@" <<'PY'
import datetime
import json
import os
import shutil
import stat
import sys

action = sys.argv[1]
args = sys.argv[2:]


def read_json_obj(file_path, label):
    try:
        with open(file_path, "r", encoding="utf-8") as fh:
            raw = fh.read()
    except OSError as err:
        raise RuntimeError(f"无法读取 {label} ({file_path}): {err}")
    try:
        data = json.loads(raw)
    except json.JSONDecodeError as err:
        raise RuntimeError(f"{label} JSON 格式无效 ({file_path}): {err}")
    if not isinstance(data, dict):
        raise RuntimeError(f"{label} 根节点必须是 JSON 对象 ({file_path})")
    return data


def validate_profile_obj(data, file_path):
    deps = data.get("dependencies")
    if deps is not None and not isinstance(deps, dict):
        raise RuntimeError(f"profile package.json 的 dependencies 必须是对象 ({file_path})")
    dsh = data.get("dsh")
    if dsh is not None:
        if not isinstance(dsh, dict):
            raise RuntimeError(f"profile package.json 的 dsh 字段必须是对象 ({file_path})")
        profile = dsh.get("profile")
        if profile is not None:
            if not isinstance(profile, dict):
                raise RuntimeError(f"profile package.json 的 dsh.profile 必须是对象 ({file_path})")
            bundles = profile.get("bundles")
            if bundles is not None and not isinstance(bundles, list):
                raise RuntimeError(f"profile package.json 的 dsh.profile.bundles 必须是数组 ({file_path})")


def write_atomic_temp(tmp_path, data, source_path):
    text = json.dumps(data, indent=2, ensure_ascii=False) + "\n"
    with open(tmp_path, "w", encoding="utf-8") as fh:
        fh.write(text)
    mode = stat.S_IMODE(os.stat(source_path).st_mode)
    os.chmod(tmp_path, mode)
    with open(tmp_path, "r", encoding="utf-8") as fh:
        check = json.load(fh)
    if not isinstance(check, dict):
        raise RuntimeError("暂存 JSON 校验失败")


REQUIRED_RUNTIME_FILES = (
    "lib/index.js",
    "lib/client.js",
    "lib/mempipe-worker.py",
    "lib/mempipe/LICENSE-APACHE-2.0.txt",
    "lib/mempipe/NOTICE.md",
    "lib/mempipe/adapter.py",
    "lib/mempipe/agent.py",
    "lib/mempipe/baseline.py",
    "lib/mempipe/engine.py",
    "lib/mempipe/fact_governance.py",
    "lib/mempipe/mempipe.py",
    "lib/mempipe/migrator.py",
    "lib/mempipe/retrieval.py",
    "lib/mempipe/search_index.py",
    "lib/mempipe/templates/stage_one_input_v2.md",
    "lib/mempipe/templates/stage_one_system_v2.md",
    "lib/mempipe/templates/consolidation_v2.md",
    "lib/openui-schema.json",
    "lib/prompt.txt",
    "scripts/rollback-to-v022.mjs",
    "cordis.patch.yml",
    "locale/zh.json",
    "locale/en.json",
    "LICENSE",
)


def realpath_safe(p):
    try:
        return os.path.realpath(p)
    except OSError:
        return os.path.abspath(p)


def describe_dep_conflict(dep):
    if not isinstance(dep, str):
        return "invalid dependency value type"
    if dep.startswith("file:"):
        return "external file target" if dep[5:].strip() else "empty file target"
    return "external registry or VCS spec"


def check_install_dep_conflict(dep, pkg_name, pkg_path, plugin_dir, link_path, link_state, is_legacy):
    matches_own = False
    if isinstance(dep, str) and dep.startswith("file:"):
        raw_target = dep[5:]
        if raw_target.strip():
            resolved = os.path.abspath(os.path.join(os.path.dirname(pkg_path), raw_target))
            real_target = realpath_safe(resolved)
            real_plugin = realpath_safe(plugin_dir)
            real_link = realpath_safe(link_path)
            if dep == f"file:{plugin_dir}" or real_target == real_plugin:
                matches_own = True
            elif link_state == "own_copy" and real_target == real_link:
                matches_own = True
    if not matches_own:
        conflict_kind = describe_dep_conflict(dep)
        label = "Existing legacy dependency entry" if is_legacy else "Existing dependency entry"
        raise RuntimeError(
            f'{label} for "{pkg_name}" points to a conflicting target ({conflict_kind}); pass --force to replace.'
        )


def check_uninstall_dep_conflict(dep, pkg_name, pkg_path, plugin_dir, link_path, link_state):
    if isinstance(dep, str) and dep.startswith("file:"):
        raw_target = dep[5:]
        if not raw_target.strip():
            raise RuntimeError(
                f'Existing dependency entry for "{pkg_name}" points to a conflicting target (empty file target); pass --force to uninstall.'
            )
        resolved = os.path.abspath(os.path.join(os.path.dirname(pkg_path), raw_target))
        real_target = realpath_safe(resolved)
        real_plugin = realpath_safe(plugin_dir)
        real_link = realpath_safe(link_path)
        if real_target != real_plugin and real_target != real_link and (os.path.exists(resolved) or link_state != "none"):
            raise RuntimeError(
                f'Existing dependency entry for "{pkg_name}" points to a conflicting target (external file target); pass --force to uninstall.'
            )
    else:
        conflict_kind = describe_dep_conflict(dep)
        raise RuntimeError(
            f'Existing dependency entry for "{pkg_name}" points to a conflicting target ({conflict_kind}); pass --force to uninstall.'
        )


def assert_readable_nonempty_file(file_path, label):
    try:
        st = os.stat(file_path)
    except OSError as err:
        raise RuntimeError(f"缺少插件运行文件 {label} ({file_path}): {err}")
    if not stat.S_ISREG(st.st_mode):
        raise RuntimeError(f"插件运行文件 {label} 不是常规文件 ({file_path})")
    if st.st_size <= 0:
        raise RuntimeError(f"插件运行文件 {label} 为空文件 ({file_path})")
    if not os.access(file_path, os.R_OK):
        raise RuntimeError(f"插件运行文件 {label} 不可读 ({file_path})")
    try:
        with open(file_path, "rb") as fh:
            if len(fh.read(1)) < 1:
                raise RuntimeError("读取字节数为 0")
    except OSError as err:
        raise RuntimeError(f"插件运行文件 {label} 不可读 ({file_path}): {err}")


def validate_plugin_runtime_files(plugin_dir):
    for rel in REQUIRED_RUNTIME_FILES:
        assert_readable_nonempty_file(os.path.join(plugin_dir, rel), rel)


def should_skip_mempipe_entry(name):
    if name in ("__pycache__", ".git", ".DS_Store"):
        return True
    if name.startswith("home") or name.startswith("tmp"):
        return True
    if name.endswith((".pyc", ".pyo", ".pyd")):
        return True
    if ".sqlite" in name:
        return True
    return False


def copy_dir_filtered(src, dst, skip_fn=None):
    os.makedirs(dst, exist_ok=True)
    for entry in os.listdir(src):
        if skip_fn and skip_fn(entry):
            continue
        s = os.path.join(src, entry)
        d = os.path.join(dst, entry)
        if os.path.isdir(s) and not os.path.islink(s):
            copy_dir_filtered(s, d, skip_fn)
        elif os.path.isfile(s):
            shutil.copy2(s, d)


try:
    if action == "validate-plugin":
        plugin_pkg_path, expected_name = args[0], args[1]
        uninstall_flag = args[2] if len(args) > 2 else "0"
        assert_readable_nonempty_file(plugin_pkg_path, "package.json")
        data = read_json_obj(plugin_pkg_path, "插件 package.json")
        if data.get("name") != expected_name:
            raise RuntimeError(f"插件 package.json name 应为 {expected_name}，实际为 {data.get('name')}")
        if uninstall_flag != "1":
            validate_plugin_runtime_files(os.path.dirname(plugin_pkg_path))
    elif action == "realpath":
        print(os.path.realpath(args[0]))
    elif action == "readlink-resolved":
        print(os.path.realpath(args[0]))
    elif action == "prepare-install":
        (
            pkg_path,
            tmp_path,
            name,
            dep_spec,
            plugin_dir,
            link_path,
            link_state,
            legacy_name,
            legacy_link_path,
            legacy_link_state,
            force_str,
        ) = args
        force = force_str == "1"
        data = read_json_obj(pkg_path, "profile package.json")
        validate_profile_obj(data, pkg_path)
        deps = data.get("dependencies")
        has_dep = isinstance(deps, dict) and name in deps
        current_dep = deps.get(name) if has_dep else None
        has_legacy_dep = bool(legacy_name and isinstance(deps, dict) and legacy_name in deps)
        current_legacy_dep = deps.get(legacy_name) if has_legacy_dep else None

        if has_dep and not force:
            check_install_dep_conflict(current_dep, name, pkg_path, plugin_dir, link_path, link_state, False)
        if has_legacy_dep and not force:
            check_install_dep_conflict(
                current_legacy_dep, legacy_name, pkg_path, plugin_dir, legacy_link_path, legacy_link_state, True
            )

        bundles = (data.get("dsh") or {}).get("profile", {}).get("bundles")
        has_bundle = isinstance(bundles, list) and name in bundles
        has_legacy_bundle = bool(legacy_name and isinstance(bundles, list) and legacy_name in bundles)
        if current_dep == dep_spec and has_bundle and not has_legacy_dep and not has_legacy_bundle:
            print("UNCHANGED")
        else:
            dep_map = data.setdefault("dependencies", {})
            if has_legacy_dep:
                del dep_map[legacy_name]
            dep_map[name] = dep_spec
            profile_obj = data.setdefault("dsh", {}).setdefault("profile", {})
            bundle_list = profile_obj.setdefault("bundles", [])
            if has_legacy_bundle:
                bundle_list = [b for b in bundle_list if b != legacy_name]
                profile_obj["bundles"] = bundle_list
            if name not in bundle_list:
                bundle_list.append(name)
            write_atomic_temp(tmp_path, data, pkg_path)
            print("MIGRATED" if (has_legacy_dep or has_legacy_bundle) else "CHANGED")
    elif action == "prepare-uninstall":
        (
            pkg_path,
            tmp_path,
            name,
            plugin_dir,
            link_path,
            link_state,
            legacy_name,
            legacy_link_path,
            legacy_link_state,
            force_str,
        ) = args
        force = force_str == "1"
        data = read_json_obj(pkg_path, "profile package.json")
        validate_profile_obj(data, pkg_path)
        deps = data.get("dependencies")
        has_dep = isinstance(deps, dict) and name in deps
        current_dep = deps.get(name) if has_dep else None
        has_legacy_dep = bool(legacy_name and isinstance(deps, dict) and legacy_name in deps)
        current_legacy_dep = deps.get(legacy_name) if has_legacy_dep else None
        bundles = (data.get("dsh") or {}).get("profile", {}).get("bundles")
        has_bundle = isinstance(bundles, list) and name in bundles
        has_legacy_bundle = bool(legacy_name and isinstance(bundles, list) and legacy_name in bundles)

        if has_dep and not force:
            check_uninstall_dep_conflict(current_dep, name, pkg_path, plugin_dir, link_path, link_state)
        if has_legacy_dep and not force:
            check_uninstall_dep_conflict(
                current_legacy_dep, legacy_name, pkg_path, plugin_dir, legacy_link_path, legacy_link_state
            )

        if not has_dep and not has_bundle and not has_legacy_dep and not has_legacy_bundle:
            print("UNCHANGED")
        else:
            if has_dep:
                del data["dependencies"][name]
            if has_legacy_dep:
                del data["dependencies"][legacy_name]
            if has_bundle or has_legacy_bundle:
                data["dsh"]["profile"]["bundles"] = [b for b in bundles if b != name and b != legacy_name]
            write_atomic_temp(tmp_path, data, pkg_path)
            print("CHANGED")
    elif action == "copy-plugin":
        src_dir, dst_dir, name = args
        pkg_path = os.path.join(src_dir, "package.json")
        assert_readable_nonempty_file(pkg_path, "package.json")
        pkg_data = read_json_obj(pkg_path, "插件 package.json")
        validate_plugin_runtime_files(src_dir)

        shutil.copy2(pkg_path, os.path.join(dst_dir, "package.json"))
        for fname in ("cordis.patch.yml", "LICENSE"):
            s = os.path.join(src_dir, fname)
            assert_readable_nonempty_file(s, fname)
            shutil.copy2(s, os.path.join(dst_dir, fname))
        for fname in ("README.md", "README.en.md"):
            s = os.path.join(src_dir, fname)
            if os.path.isfile(s):
                shutil.copy2(s, os.path.join(dst_dir, fname))
        locale_src = os.path.join(src_dir, "locale")
        if not os.path.isdir(locale_src):
            raise RuntimeError(f"缺少插件 locale 目录 ({locale_src})")
        copy_dir_filtered(locale_src, os.path.join(dst_dir, "locale"), lambda n: n == ".DS_Store")

        lib_src = os.path.join(src_dir, "lib")
        if not os.path.isdir(lib_src):
            raise RuntimeError(f"缺少插件 lib 目录 ({lib_src})")
        lib_dst = os.path.join(dst_dir, "lib")
        os.makedirs(lib_dst, exist_ok=True)
        for fname in ("index.js", "client.js", "openui-schema.json", "prompt.txt", "mempipe-worker.py"):
            s = os.path.join(lib_src, fname)
            assert_readable_nonempty_file(s, f"lib/{fname}")
            shutil.copy2(s, os.path.join(lib_dst, fname))
        mempipe_src = os.path.join(lib_src, "mempipe")
        if not os.path.isdir(mempipe_src):
            raise RuntimeError(f"缺少插件 lib/mempipe 目录 ({mempipe_src})")
        copy_dir_filtered(mempipe_src, os.path.join(lib_dst, "mempipe"), should_skip_mempipe_entry)
        assets_src = os.path.join(lib_src, "assets")
        if os.path.isdir(assets_src):
            copy_dir_filtered(assets_src, os.path.join(lib_dst, "assets"), lambda n: n == ".DS_Store")
        scripts_src = os.path.join(src_dir, "scripts")
        if os.path.isdir(scripts_src):
            scripts_dst = os.path.join(dst_dir, "scripts")
            os.makedirs(scripts_dst, exist_ok=True)
            rb = os.path.join(scripts_src, "rollback-to-v022.mjs")
            assert_readable_nonempty_file(rb, "scripts/rollback-to-v022.mjs")
            shutil.copy2(rb, os.path.join(scripts_dst, "rollback-to-v022.mjs"))
        validate_plugin_runtime_files(dst_dir)
        marker = {
            "mode": "copy",
            "name": name,
            "version": pkg_data.get("version") if isinstance(pkg_data.get("version"), str) else "0.0.0",
            "installedAt": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        }
        with open(os.path.join(dst_dir, ".daybreak-install.json"), "w", encoding="utf-8") as fh:
            fh.write(json.dumps(marker, indent=2, ensure_ascii=False) + "\n")
    else:
        raise RuntimeError(f"Unknown helper action: {action}")
except Exception as err:
    print(f"错误：{err}", file=sys.stderr)
    sys.exit(1)
PY
  fi
}

run_json_helper "validate-plugin" "$PLUGIN_PKG" "$NAME" "$UNINSTALL"

if [[ ! -d "$PROFILE_DIR" || ! -f "$PROFILE_DIR/package.json" ]]; then
  echo "找不到有效的 DSH profile：${PROFILE_DIR}/package.json" >&2
  if [[ -d "$DSH_ROOT/profiles" ]]; then
    found_profiles=""
    for entry in "$DSH_ROOT/profiles"/*; do
      if [[ -d "$entry" && -f "$entry/package.json" ]]; then
        pname="$(basename "$entry")"
        found_profiles="${found_profiles:+$found_profiles, }$pname"
      fi
    done
    if [[ -n "$found_profiles" ]]; then
      echo "当前可用 profiles: $found_profiles" >&2
    fi
  fi
  cat >&2 <<EOF

初始化指引：
  1. 先启动一次 DeepSeek Harness 完成初始化，使目标 profile 目录与 package.json 生成；
  2. 或使用 --profile <name> / --profile-dir <path> 指定已初始化的 profile；
  3. 如 DSH 数据不在默认位置，可先设置环境变量 DSH_HOME（当前：${DSH_ROOT}）。
EOF
  exit 1
fi

PROFILE_DIR_ABS="$(run_json_helper "realpath" "$PROFILE_DIR")"
PKG="$PROFILE_DIR_ABS/package.json"
NM_DIR="$PROFILE_DIR_ABS/node_modules"
LINK="$NM_DIR/$NAME"
LEGACY_LINK="$NM_DIR/$LEGACY_NAME"

if [[ -e "$NM_DIR" && ! -d "$NM_DIR" ]]; then
  echo "错误：$NM_DIR 已存在但不是目录，无法安装。" >&2
  exit 1
fi

inspect_link_entry() {
  local entry_path="$1"
  local state_var="$2"
  local desc_var="$3"
  local state="none"
  local desc=""
  if [[ -L "$entry_path" ]]; then
    local target
    target="$(run_json_helper "readlink-resolved" "$entry_path")"
    if [[ "$target" == "$PLUGIN_DIR" ]]; then
      state="own_symlink"
    else
      state="other_symlink"
      desc="外部软链"
    fi
  elif [[ -e "$entry_path" ]]; then
    if [[ -d "$entry_path" && -f "$entry_path/.daybreak-install.json" ]]; then
      state="own_copy"
    else
      state="other_entry"
      if [[ -d "$entry_path" ]]; then
        desc="非本脚本托管的真实目录"
      else
        desc="非目录文件"
      fi
    fi
  fi
  printf -v "$state_var" '%s' "$state"
  printf -v "$desc_var" '%s' "$desc"
}

LINK_STATE="none"
EXISTING_DESC=""
inspect_link_entry "$LINK" LINK_STATE EXISTING_DESC

LEGACY_LINK_STATE="none"
LEGACY_EXISTING_DESC=""
inspect_link_entry "$LEGACY_LINK" LEGACY_LINK_STATE LEGACY_EXISTING_DESC

safe_remove_path() {
  local target="$1"
  if [[ -z "$target" ]]; then
    return 0
  fi
  if [[ -L "$target" || -f "$target" ]]; then
    rm -f "$target"
  elif [[ -d "$target" ]]; then
    rm -rf "$target"
  fi
}

TMP_PKG=""
ORIG_PKG_BAK=""
STAGE_DIR=""
OLD_LINK_BAK=""
LEGACY_LINK_BAK=""
CREATED_NM=0
NEW_LINK_PLACED=0
PKG_COMMITTED=0
MUTATING=0
COMMITTED=0

cleanup_on_exit() {
  local exit_code=$?
  set +e
  if [[ "$MUTATING" -eq 1 && "$COMMITTED" -eq 0 ]]; then
    if [[ -n "$STAGE_DIR" && -e "$STAGE_DIR" ]]; then
      safe_remove_path "$STAGE_DIR"
    fi
    if [[ "$NEW_LINK_PLACED" -eq 1 ]]; then
      safe_remove_path "$LINK"
    fi
    if [[ -n "$OLD_LINK_BAK" && ( -L "$OLD_LINK_BAK" || -e "$OLD_LINK_BAK" ) ]]; then
      mv "$OLD_LINK_BAK" "$LINK"
    fi
    if [[ -n "$LEGACY_LINK_BAK" && ( -L "$LEGACY_LINK_BAK" || -e "$LEGACY_LINK_BAK" ) ]]; then
      mv "$LEGACY_LINK_BAK" "$LEGACY_LINK"
    fi
    if [[ "$CREATED_NM" -eq 1 && -d "$NM_DIR" ]]; then
      rmdir "$NM_DIR" 2>/dev/null || true
    fi
    if [[ "$PKG_COMMITTED" -eq 1 && -n "$ORIG_PKG_BAK" && -f "$ORIG_PKG_BAK" ]]; then
      mv -f "$ORIG_PKG_BAK" "$PKG"
    fi
  fi
  if [[ -n "$TMP_PKG" ]]; then
    rm -f "$TMP_PKG"
  fi
  if [[ -n "$ORIG_PKG_BAK" ]]; then
    rm -f "$ORIG_PKG_BAK"
  fi
  exit "$exit_code"
}
trap cleanup_on_exit EXIT

if [[ "$UNINSTALL" -eq 1 ]]; then
  if [[ ( "$LINK_STATE" == "other_symlink" || "$LINK_STATE" == "other_entry" ) && "$FORCE" -ne 1 ]]; then
    echo "拒绝卸载：node_modules/${NAME} 为${EXISTING_DESC}。如确认移除，请追加 --force。" >&2
    exit 1
  fi
  if [[ ( "$LEGACY_LINK_STATE" == "other_symlink" || "$LEGACY_LINK_STATE" == "other_entry" ) && "$FORCE" -ne 1 ]]; then
    echo "拒绝卸载旧版包 ${LEGACY_NAME}：node_modules/${LEGACY_NAME} 为${LEGACY_EXISTING_DESC}。如确认移除，请追加 --force。" >&2
    exit 1
  fi
  if [[ ! -w "$PKG" ]]; then
    echo "错误：profile package.json 不可写 ($PKG)。" >&2
    exit 1
  fi

  TMP_PKG="$(mktemp "$PROFILE_DIR_ABS/.package.json.tmp.XXXXXX")"
  PKG_STATUS="$(run_json_helper "prepare-uninstall" "$PKG" "$TMP_PKG" "$NAME" "$PLUGIN_DIR" "$LINK" "$LINK_STATE" "$LEGACY_NAME" "$LEGACY_LINK" "$LEGACY_LINK_STATE" "$FORCE")"

  ORIG_PKG_BAK="$(mktemp "$PROFILE_DIR_ABS/.package.json.orig.XXXXXX")"
  cp -p "$PKG" "$ORIG_PKG_BAK"

  MUTATING=1
  if [[ "$LINK_STATE" != "none" ]]; then
    OLD_LINK_BAK="$NM_DIR/.${NAME}.uninstall.$$"
    mv "$LINK" "$OLD_LINK_BAK"
  fi
  if [[ "$LEGACY_LINK_STATE" != "none" ]]; then
    LEGACY_LINK_BAK="$NM_DIR/.${LEGACY_NAME}.uninstall.$$"
    mv "$LEGACY_LINK" "$LEGACY_LINK_BAK"
  fi
  if [[ "$PKG_STATUS" == "CHANGED" ]]; then
    mv -f "$TMP_PKG" "$PKG"
    TMP_PKG=""
    PKG_COMMITTED=1
  fi
  COMMITTED=1

  if [[ "$PKG_STATUS" == "CHANGED" ]]; then
    mv -f "$ORIG_PKG_BAK" "$PKG.bak-immersive"
    ORIG_PKG_BAK=""
  fi
  safe_remove_path "$OLD_LINK_BAK"
  OLD_LINK_BAK=""
  safe_remove_path "$LEGACY_LINK_BAK"
  LEGACY_LINK_BAK=""

  if [[ "$LINK_STATE" == "none" && "$LEGACY_LINK_STATE" == "none" && "$PKG_STATUS" == "UNCHANGED" ]]; then
    echo "profile (${PROFILE_DIR_ABS}) 中未挂载 ${NAME}，无需变更。"
  elif [[ "$LEGACY_LINK_STATE" != "none" ]]; then
    echo "已从 profile (${PROFILE_DIR_ABS}) 移除 ${NAME} 及旧版 ${LEGACY_NAME}。"
  else
    echo "已从 profile (${PROFILE_DIR_ABS}) 移除 ${NAME}。"
  fi
  echo "已保留用户数据目录（如 REVERIE 记忆与账本）：${DSH_ROOT}/storages/immersive-companion/"
  echo "重启 DeepSeek Harness 后生效。"
  exit 0
fi

# Install path
if [[ ( "$LINK_STATE" == "other_symlink" || "$LINK_STATE" == "other_entry" ) && "$FORCE" -ne 1 ]]; then
  echo "拒绝覆盖：node_modules/${NAME} 已存在且为${EXISTING_DESC}。如需替换请使用 --force。" >&2
  exit 1
fi
if [[ ( "$LEGACY_LINK_STATE" == "other_symlink" || "$LEGACY_LINK_STATE" == "other_entry" ) && "$FORCE" -ne 1 ]]; then
  echo "拒绝迁移旧版包 ${LEGACY_NAME}：node_modules/${LEGACY_NAME} 为${LEGACY_EXISTING_DESC}。如需替换请使用 --force。" >&2
  exit 1
fi

if [[ ! -w "$PKG" ]]; then
  echo "错误：profile package.json 不可写 ($PKG)。" >&2
  exit 1
fi

if [[ "$MODE" == "symlink" ]]; then
  DEP_SPEC="file:$PLUGIN_DIR"
else
  DEP_SPEC="file:./node_modules/$NAME"
fi

TMP_PKG="$(mktemp "$PROFILE_DIR_ABS/.package.json.tmp.XXXXXX")"
PKG_STATUS="$(run_json_helper "prepare-install" "$PKG" "$TMP_PKG" "$NAME" "$DEP_SPEC" "$PLUGIN_DIR" "$LINK" "$LINK_STATE" "$LEGACY_NAME" "$LEGACY_LINK" "$LEGACY_LINK_STATE" "$FORCE")"

ORIG_PKG_BAK="$(mktemp "$PROFILE_DIR_ABS/.package.json.orig.XXXXXX")"
cp -p "$PKG" "$ORIG_PKG_BAK"

MUTATING=1
if [[ ! -d "$NM_DIR" ]]; then
  mkdir -p "$NM_DIR"
  CREATED_NM=1
fi

if [[ "$MODE" == "symlink" ]]; then
  if [[ "$LINK_STATE" != "own_symlink" ]]; then
    if [[ "$LINK_STATE" != "none" ]]; then
      OLD_LINK_BAK="$NM_DIR/.${NAME}.old.$$"
      mv "$LINK" "$OLD_LINK_BAK"
    fi
    ln -s "$PLUGIN_DIR" "$LINK"
    NEW_LINK_PLACED=1
  fi
else
  STAGE_DIR="$(mktemp -d "$NM_DIR/.${NAME}.stage.XXXXXX")"
  chmod 755 "$STAGE_DIR"
  run_json_helper "copy-plugin" "$PLUGIN_DIR" "$STAGE_DIR" "$NAME"
  if [[ "$LINK_STATE" != "none" ]]; then
    OLD_LINK_BAK="$NM_DIR/.${NAME}.old.$$"
    mv "$LINK" "$OLD_LINK_BAK"
  fi
  mv "$STAGE_DIR" "$LINK"
  STAGE_DIR=""
  NEW_LINK_PLACED=1
fi

if [[ "$LEGACY_LINK_STATE" != "none" ]]; then
  LEGACY_LINK_BAK="$NM_DIR/.${LEGACY_NAME}.migrate.$$"
  mv "$LEGACY_LINK" "$LEGACY_LINK_BAK"
fi

if [[ "$PKG_STATUS" != "UNCHANGED" ]]; then
  mv -f "$TMP_PKG" "$PKG"
  TMP_PKG=""
  PKG_COMMITTED=1
fi

COMMITTED=1

if [[ "$PKG_STATUS" != "UNCHANGED" ]]; then
  mv -f "$ORIG_PKG_BAK" "$PKG.bak-immersive"
  ORIG_PKG_BAK=""
fi
safe_remove_path "$OLD_LINK_BAK"
OLD_LINK_BAK=""
safe_remove_path "$LEGACY_LINK_BAK"
LEGACY_LINK_BAK=""

if [[ "$MODE" == "symlink" ]]; then
  echo "已链接 ${LINK} → ${PLUGIN_DIR}"
else
  echo "已复制安装到 ${LINK}"
fi
if [[ "$PKG_STATUS" == "MIGRATED" || "$LEGACY_LINK_STATE" != "none" ]]; then
  echo "已自动从旧版包 ${LEGACY_NAME} 平滑迁移至 ${NAME}（用户数据目录 ${DSH_ROOT}/storages/immersive-companion/ 已完整保留）"
fi
if [[ "$PKG_STATUS" != "UNCHANGED" ]]; then
  echo "已原子更新 ${PKG}（最新备份：${PKG}.bak-immersive）"
else
  echo "profile 配置已是最新，未重复写入 ${PKG}"
fi
echo
echo "完成。重启 DeepSeek Harness（⌘Q 后重开）即可使用 Daybreak for DSH。"
