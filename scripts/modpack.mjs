// Checks a shared modpack from an issue, and publishes it once the issue is approved.
// Everything in the issue and its file comes from a stranger, so nothing from it is ever run or used as a path.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';

const MAX_SIZE = 5 * 1024 * 1024;
const SETTING = /\.(json|jsonc|json5|cfg|ini|txt|yaml|yml|toml|xml)$/i;
const MOD_DIRS = ['BepInEx/plugins/', 'BepInEx/patchers/', 'BepInEx/config/', 'SPT_Runtime/user/mods/', 'SPT_Runtime/user/patchers/'];

class Rejected extends Error {}

const plain = (text, max) => String(text ?? '').replace(/[\p{Cc}\p{Cf}]+/gu, ' ').trim().slice(0, max);
// Keeps text from a stranger from becoming links, mentions or formatting in a comment.
const quoted = (text) => '`' + plain(text, 200).replaceAll('`', "'") + '`';

export function readForm(body) {
  const form = {};
  for (const part of String(body ?? '').replaceAll('\r', '').split(/^### /m).slice(1)) {
    const end = part.indexOf('\n');
    form[part.slice(0, end).trim()] ??= part.slice(end + 1).trim();
  }

  const name = plain(form.Name, 100);
  const description = plain(form.Description, 1000);
  if (!name || name.length > 60) throw new Rejected('The name has to be 1 to 60 characters.');
  if (!description || description.length > 500) throw new Rejected('The description has to be 1 to 500 characters.');
  const links = [...new Set((form.File ?? '').match(/https:\/\/github\.com\/user-attachments\/files\/\d+\/[\w.%-]+\.json/g) ?? [])];
  if (links.length !== 1) throw new Rejected('The form needs exactly one .json file, dropped in the File field.');
  return { name, description, link: links[0] };
}

export function readSetup(bytes) {
  let setup;
  try {
    setup = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''));
  } catch {
    throw new Rejected('The file is not a modpack from the app.');
  }

  const isText = (value) => typeof value === 'string' && value.length > 0;
  const isId = (value) => Number.isInteger(value) && value > 0;
  if (setup?.formatVersion !== 1 || !/^\d+\.\d+\.\d+$/.test(setup.sptVersion) || !Array.isArray(setup.mods) || !Array.isArray(setup.handMods)
    || !setup.mods.every((m) => isId(m?.modId) && isId(m.versionId) && isText(m.name) && isText(m.version) && Array.isArray(m.settings)
      && m.settings.every((s) => isText(s?.path) && typeof s.content === 'string'))
    || !setup.handMods.every((m) => isText(m?.name))) {
    throw new Rejected('The file is not a modpack from the app.');
  }

  if (setup.mods.length === 0) throw new Rejected('The pack has no mods that can be downloaded.');
  for (const { path } of setup.mods.flatMap((m) => m.settings)) {
    if (!SETTING.test(path) || !MOD_DIRS.some((d) => path.startsWith(d)) || /[\\:*?"<>|\p{Cc}]/u.test(path) || path.split('/').some((p) => !p || /[. ]$/.test(p))) {
      throw new Rejected(`The pack has a file that is not a mod setting: ${quoted(path)}`);
    }
  }

  return setup;
}

/** The list with the pack in it. A name belongs to the account that used it first. */
export function addPack(index, { name, description, author, authorId, setup, sha256, now }) {
  const known = index.packs.find((p) => p.name.toLowerCase() === name.toLowerCase());
  if (known && known.authorId !== authorId) throw new Rejected('Someone else already shared a pack with this name. Choose another one.');
  const pack = {
    id: known?.id ?? index.packs.reduce((max, p) => Math.max(max, p.id), 0) + 1,
    name, author, authorId, description,
    sptVersion: setup.sptVersion,
    revision: (known?.revision ?? 0) + 1,
    updatedAt: now,
    sha256,
    mods: setup.mods.map((m) => ({ name: plain(m.name, 100), version: plain(m.version, 50) })),
    handMods: setup.handMods.map((m) => plain(m.name, 100)),
  };
  return { pack, index: { ...index, packs: [...index.packs.filter((p) => p !== known), pack].sort((a, b) => a.id - b.id) } };
}

async function api(path, method = 'GET', body = undefined) {
  const response = await fetch(`https://api.github.com/repos/${process.env.GITHUB_REPOSITORY}${path}`, {
    method,
    headers: { authorization: `Bearer ${process.env.GH_TOKEN}`, accept: 'application/vnd.github+json' },
    body: body && JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`${method} ${path}: ${response.status}`);
  return response.json();
}

async function download(link) {
  const response = await fetch(link, { signal: AbortSignal.timeout(60_000) });
  if (!response.ok) throw new Rejected('The file could not be downloaded. Drop it in the form again.');
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length > MAX_SIZE) throw new Rejected('The file is larger than 5 MB.');
  return bytes;
}

async function main(action) {
  const { issue } = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
  const say = (body) => api(`/issues/${issue.number}/comments`, 'POST', { body });
  try {
    const form = readForm(issue.body);
    const bytes = await download(form.link);
    const setup = readSetup(bytes);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const current = JSON.parse(readFileSync('index.json', 'utf8'));
    const { pack, index } = addPack(current, {
      ...form, setup, sha256, author: issue.user.login, authorId: issue.user.id, now: new Date().toISOString(),
    });
    // Ties an approval to what the summary showed.
    const mark = `<!-- checked ${createHash('sha256').update(JSON.stringify([form.name, form.description, sha256])).digest('hex')} -->`;
    if (action === 'check') {
      const settings = setup.mods.flatMap((m) => m.settings);
      await say([
        mark,
        `**${quoted(pack.name)}** for SPT ${pack.sptVersion}, ${pack.revision === 1 ? 'a new pack' : `update ${pack.revision}`}.`,
        `Mods (${pack.mods.length}):`,
        ...setup.mods.slice(0, 200).map((m) => `- ${quoted(`${m.name} ${m.version}`)} (sp-mod.com id ${m.modId})`),
        ...(pack.handMods.length ? ['', 'Not included, because they were added by hand:', ...pack.handMods.slice(0, 50).map((n) => `- ${quoted(n)}`)] : []),
        '', `Changed settings (${settings.length}):`,
        ...settings.slice(0, 200).map((s) => `- ${quoted(s.path)}`),
        '', 'It is waiting for approval.',
      ].join('\n').slice(0, 60_000));
      return;
    }

    const comments = await api(`/issues/${issue.number}/comments?per_page=100`);
    const last = comments.filter((c) => c.user.login === 'github-actions[bot]' && c.body.startsWith('<!-- checked ')).at(-1);
    if (!last?.body.startsWith(mark)) {
      throw new Rejected('This changed after it was checked. Look at the new summary, then remove the `approved` label and add it again.');
    }

    mkdirSync(`packs/${pack.id}`, { recursive: true });
    writeFileSync(`packs/${pack.id}/setup.json`, bytes);
    writeFileSync('index.json', JSON.stringify(index, null, 2) + '\n');
    const git = (...args) => execFileSync('git', args, { stdio: 'inherit' });
    git('config', 'user.name', 'github-actions[bot]');
    git('config', 'user.email', '41898282+github-actions[bot]@users.noreply.github.com');
    git('add', 'index.json', `packs/${pack.id}/setup.json`);
    git('commit', '-m', `Publish pack ${pack.id}, revision ${pack.revision}`);
    git('push');
    await say('Published. It shows up in the app within a few minutes.');
    await api(`/issues/${issue.number}`, 'PATCH', { state: 'closed', state_reason: 'completed' });
  } catch (error) {
    if (!(error instanceof Rejected)) throw error;
    await say(`This can't be published yet. ${error.message}`);
    process.exitCode = 1;
  }
}

if (['check', 'publish'].includes(process.argv[2])) await main(process.argv[2]);
