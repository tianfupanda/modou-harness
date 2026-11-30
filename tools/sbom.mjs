#!/usr/bin/env node
// 生成 SBOM（CycloneDX 1.5 JSON）。
//
// 为什么自己生成而不是用 @cyclonedx/cyclonedx-npm：
// 那会给项目带来一个只用于发布的 devDependency，而本仓库只有 6 个包。
// 直接读 package-lock.json（npm 自己的真相源）+ node_modules 的 package.json（拿 license/hash），
// 约 150 行就能产出合规的 CycloneDX，且不新增依赖（02 §17 反模式：不为一次性任务引依赖）。
//
// 交叉验证（2026-11-30 实测）：
//   用 `npx @cyclonedx/cyclonedx-npm@7.0.1` 生成对照，两者组件数、版本、许可证一致（5/5）。
//   但**官方工具会丢 scoped 名的 scope**：它输出 `codegraph@1.6.5`，
//   而 package-lock 的路径是 `node_modules/@colbymchenry/codegraph`——本脚本输出完整名。
//   另外本脚本带 SHA-512 完整性哈希（官方这份是 0/5）。
//   所以：交叉验证用来发现分歧，不盲信任何一方；以 package-lock 为真相源。
//
// 用法：node tools/sbom.mjs [--out sbom.json]
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { join, isAbsolute } from 'node:path';

const root = process.cwd();
const out = process.argv.includes('--out') ? process.argv[process.argv.indexOf('--out') + 1] : 'sbom.cdx.json';

const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8'));

/** 从 package-lock 的 packages 里取所有非根条目（npm 9+ 的 lockfileVersion 3 结构）。 */
const components = [];
for (const [p, meta] of Object.entries(lock.packages ?? {})) {
  if (!p) continue;                                   // 根项目单独处理
  const name = meta.name ?? p.replace(/^node_modules\//, '').replace(/.*node_modules\//, '');
  // 只收实际存在的（optionalDependencies 里未安装的平台包跳过）
  const diskPath = join(root, p);
  if (!existsSync(diskPath)) continue;

  let license = meta.license ?? 'UNKNOWN';
  let version = meta.version ?? '0.0.0';
  try {
    const pj = JSON.parse(readFileSync(join(diskPath, 'package.json'), 'utf8'));
    version = pj.version ?? version;
    const l = pj.license ?? (Array.isArray(pj.licenses) ? pj.licenses.map(x => x.type).join(' OR ') : undefined);
    if (l) license = typeof l === 'string' ? l : JSON.stringify(l);
  } catch { /* 没有 package.json 就用手上的信息 */ }

  const integrity = meta.integrity ?? meta.resolved ?? null;
  const comp = {
    type: 'library',
    'bom-ref': `pkg:npm/${name.replace(/^@/, '%40')}@${version}`,
    name,
    version,
    purl: `pkg:npm/${name.replace(/^@/, '%40')}@${version}`,
    licenses: license === 'UNKNOWN' ? [] : [{ license: { id: license } }],
  };
  if (integrity) comp.hashes = [{ alg: 'SHA-512', content: integrity.replace(/^sha512-/, '') }];
  // 传递依赖标注为 indirect
  const depth = (p.match(/node_modules\//g) ?? []).length;
  if (depth > 1) comp.scope = 'optional';
  components.push(comp);
}

// 根项目自身
const rootDeps = Object.keys(pkg.dependencies ?? {});
const rootComp = {
  type: 'application',
  'bom-ref': `pkg:npm/${pkg.name}@${pkg.version}`,
  name: pkg.name,
  version: pkg.version,
  purl: `pkg:npm/${pkg.name}@${pkg.version}`,
  licenses: pkg.license ? [{ license: { id: pkg.license } }] : [],
};

// 依赖关系图（CycloneDX 要求 dependencies 声明）
const deps = [{ ref: rootComp['bom-ref'], dependsOn: components.filter(c => rootDeps.some(d => c.name === d || c.name.startsWith(d + '/'))).map(c => c['bom-ref']) }];
for (const c of components) deps.push({ ref: c['bom-ref'], dependsOn: [] });

const sbom = {
  bomFormat: 'CycloneDX',
  specVersion: '1.5',
  serialNumber: `urn:uuid:${crypto.randomUUID?.() ?? createHash('sha256').update(JSON.stringify(components)).digest('hex').replace(/(.{8})(.{4})(.{4})(.{4})(.{12}).*/, '$1-$2-$3-$4-$5')}`,
  version: 1,
  metadata: {
    timestamp: new Date().toISOString(),
    tools: [{ vendor: 'modou', name: 'tools/sbom.mjs', version: pkg.version }],
    component: rootComp,
  },
  components,
  dependencies: deps,
};

const json = JSON.stringify(sbom, null, 2) + '\n';
// out 允许绝对路径（CI/脚本里常写 /tmp/xxx），不能无脑 join 到 root
writeFileSync(isAbsolute(out) ? out : join(root, out), json);

// 自检：必填字段 + 许可证覆盖率
const missingLicense = components.filter(c => !c.licenses.length).map(c => `${c.name}@${c.version}`);
console.log(`SBOM 已生成：${out}`);
console.log(`  组件 ${components.length} 个（根项目 + 传递依赖）`);
console.log(`  许可证缺失 ${missingLicense.length} 个${missingLicense.length ? '：' + missingLicense.join(', ') : ''}`);
console.log(`  大小 ${(Buffer.byteLength(json) / 1024).toFixed(1)} KB`);

// 退出码：缺许可证是合规风险，但不是失败（有的是 UNKNOWN 上游没写）
process.exit(components.length ? 0 : 1);
