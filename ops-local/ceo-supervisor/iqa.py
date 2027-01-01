#!/usr/bin/env python3
"""Detector de lotes de QA de integración (OppTests, Periklos).

Cada pasada (timer de 10 min) compara, por proyecto, lo desplegado en producción con la rama principal:
los merges sin desplegar forman un lote. Cuando el lote cumple el umbral (tamaño o edad, asentado, CI),
el detector crea una tarea Paperclip asignada al agente «OMP Integración de lotes». El agente revisa el lote
y publica una Decisión `iqa.batch_verdict` con `metadata.heads`. El detector invalida esa Decisión
cuando cambia un head, amplía la misma tarea con lo nuevo, cierra el lote al desplegar y respeta el
descarte del propietario. Nunca despliega, mergea ni escribe en Netcup: por SSH solo ejecuta
`git -C <ruta> rev-parse HEAD`.

Apertura manual de un lote por debajo del umbral, con el head de cada repo del proyecto:
`iqa.py open --project <P> --expect-head <repo>=<SHA de 40> [--expect-head …]`. Solo omite el mínimo de
tamaño/edad; aborta (código 1) sin crear nada si ya hay lote, cambió un head o la CI no está probada en verde.
Una CI ausente o pendiente no vale por mucho que dure, y la heredada solo con el árbol exacto (`proven_ci`).
"""
import argparse
import fcntl
import json
import os
import re
import subprocess
import sys
import time
import urllib.error
import urllib.request
from contextlib import contextmanager

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from supervisor import ACTIVE_RUN, PENDING_WAKE, SHA_RE, UUID_RE, api, atomic_write, iso, q  # noqa: E402

PREVIEW_BIN = os.path.expanduser('~/.local/bin/opptests-qa-preview')
SCRATCH = os.path.expanduser('~/pt-scratch')
PATH_TIMES = '/home/manu/proyectos/www/path_times'
GIT_FETCH_SEC = 60
GIT_CLONE_SEC = 600
SSH_SEC = 15
GH_SEC = 30
HTTP_SEC = 10
PASS_BUDGET_SEC = 480
CI_WALK_MAX = 20
FAIL_ALERT_AFTER = 3
NO_RUN_RETRY_SEC = 120
WAKE_RETRY_MAX = 2
NO_PROGRESS_MAX = 2
AGENT_STUCK_MIN = 30
RULE_KEY = 'iqa.batch_verdict'
DETECTOR_PREFIX = '[detector]'
PROGRESS_PREFIX = '[iqa] progreso'
MERGE_RE = re.compile(r'^Merge pull request #(\d+) from [^/]+/(.+)$')
NSS_RE = re.compile(r'(?i)nss-(\d+)')
SSH_CMD_RE = re.compile(r'git -C /[\w/.-]+ rev-parse HEAD')
CI_GREEN = ('success', 'neutral', 'skipped')
CI_RED = ('failure', 'cancelled', 'timed_out', 'startup_failure')
CI_OK = ('green', 'green_inherited')
CI_WAITING = ('none', 'pending')
CI_PROVEN = ('green', 'green_same_tree')
VERDICTS = ('LISTO', 'PRUEBA', 'ROJO', 'NO_VERIFICADO')
NOTICE_AMBIENT = {
    'LISTO': 'Lote listo para desplegar',
    'PRUEBA': 'Lote para probar antes de desplegar',
    'ROJO': 'Regresión en el lote sin desplegar',
    'NO_VERIFICADO': 'Lote sin verificar',
}
DEFAULTS = dict(enabled=False, apiBase='http://127.0.0.1:3100', agentId=None, minItems=3, maxAgeHours=24,
                settleMin=30, ciStuckMin=60, minExtendIntervalMin=120, projects={})


class ObsError(Exception):
    """Fallo de observación de un repo (red, git, ssh, gh). El proyecto no avanza en esta pasada."""

    def __init__(self, kind, msg):
        super().__init__(msg)
        self.kind = kind


# ---------------------------------------------------------------- rutas, config, estado
def config_path():
    return os.environ.get('IQA_CONFIG') or os.path.expanduser('~/.config/paperclip-iqa/config.json')


def state_dir():
    return os.environ.get('IQA_STATE_DIR') or os.path.expanduser('~/.local/state/paperclip-iqa')


def sp(name):
    return os.path.join(state_dir(), name)


def load_config():
    with open(config_path()) as f:
        cfg = dict(DEFAULTS, **json.load(f))
    for k in ('companyId', 'ownerUserId'):
        if not cfg.get(k):
            raise ValueError(f'config.{k} vacío')
    if cfg['enabled'] and not UUID_RE.match(str(cfg.get('agentId') or '')):
        raise ValueError('config.enabled=true exige config.agentId (uuid)')
    for name, p in cfg['projects'].items():
        if not UUID_RE.match(str(p.get('projectId', ''))):
            raise ValueError(f'config.projects.{name}.projectId no es un uuid')
    return cfg


def load_state():
    try:
        with open(sp('state.json')) as f:
            st = json.load(f)
    except FileNotFoundError:
        st = {}
    st.setdefault('batches', {})
    st.setdefault('projects', {})
    st.setdefault('alerts', {})
    st.setdefault('ciCache', {})
    st.setdefault('postDeploy', {})
    return st


@contextmanager
def locked():
    os.makedirs(state_dir(), exist_ok=True)
    with open(sp('lock'), 'a') as lf:
        fcntl.flock(lf, fcntl.LOCK_EX)
        try:
            yield
        finally:
            fcntl.flock(lf, fcntl.LOCK_UN)


def log(msg):
    print(f'# {msg}', file=sys.stderr, flush=True)


# ---------------------------------------------------------------- E/S externa (los tests no la usan)
def run(cmd, timeout, cwd=None):
    try:
        out = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout, cwd=cwd,
                             stdin=subprocess.DEVNULL)
    except subprocess.TimeoutExpired:
        return -1, '', f'timeout {timeout}s'
    except OSError as e:
        return -1, '', str(e)
    return out.returncode, out.stdout, out.stderr.strip()


def git(mirror, *args, timeout=GIT_FETCH_SEC):
    rc, out, err = run(['git', '-C', mirror, *args], timeout)
    if rc != 0:
        raise ObsError('git', f'git {args[0]}: {err[:200]}')
    return out


def sync_mirror(repo, mirror):
    if not os.path.isdir(mirror):
        os.makedirs(os.path.dirname(mirror), exist_ok=True)
        rc, _, err = run(['git', 'clone', '-q', '--mirror', f'git@github.com:{repo}.git', mirror], GIT_CLONE_SEC)
    else:
        rc, _, err = run(['git', '-C', mirror, 'fetch', '-q', '--prune', 'origin'], GIT_FETCH_SEC)
    if rc != 0:
        raise ObsError('git', f'{repo}: mirror: {err[:200]}')


def is_ancestor(mirror, a, b):
    rc, _, _ = run(['git', '-C', mirror, 'merge-base', '--is-ancestor', a, b], GIT_FETCH_SEC)
    if rc not in (0, 1):
        raise ObsError('git', f'merge-base {a[:7]} {b[:7]}')
    return rc == 0


def ssh_cmd_ok(cmd):
    return isinstance(cmd, str) and SSH_CMD_RE.fullmatch(cmd) is not None


def read_prod(spec, prev):
    """SHA de producción. Devuelve (sha, nota). `stale_code: true` cuenta como no desplegado: se usa el anterior."""
    if 'http' in spec:
        req = urllib.request.Request(spec['http'], headers={'User-Agent': 'paperclip-iqa/1', 'Accept': 'application/json'})
        try:
            with urllib.request.urlopen(req, timeout=HTTP_SEC) as resp:
                data = json.loads(resp.read().decode())
        except (urllib.error.URLError, OSError, ValueError) as e:
            raise ObsError('prod', f"{spec['http']}: {e}")
        sha = str(data.get(spec.get('jsonKey', 'sha')) or '')
        if spec.get('staleKey') and data.get(spec['staleKey']) is True:
            if prev:
                return prev, 'stale_code'
            raise ObsError('prod', 'stale_code sin SHA previo')
    elif 'ssh' in spec:
        if not ssh_cmd_ok(spec['ssh']):
            raise ObsError('config', f"comando ssh rechazado: {spec['ssh']!r}")
        rc, out, err = run(['ssh', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', '-o', 'ControlMaster=no',
                            '-o', 'ControlPath=none', 'netcup', spec['ssh']], SSH_SEC)
        if rc != 0:
            raise ObsError('prod', f'ssh: {err[:200]}')
        sha = out.strip()
    else:
        raise ObsError('config', 'prod sin http ni ssh')
    if not SHA_RE.match(sha):
        raise ObsError('prod', f'SHA de prod inválido: {sha[:50]!r}')
    return sha, None


def latest_per_name(checks):
    """Un re-run deja el intento fallido en la lista: vale el último de cada check (mayor `id`)."""
    last = {}
    for c in checks:
        name = c.get('name')
        if name not in last or (c.get('id') or 0) > (last[name].get('id') or 0):
            last[name] = c
    return list(last.values())


def classify_checks(checks):
    if not checks:
        return 'none'
    concl = [(c.get('status'), (c.get('conclusion') or '').lower()) for c in checks]
    if any(s == 'completed' and c in CI_RED for s, c in concl):
        return 'red'
    if all(s == 'completed' and c in CI_GREEN for s, c in concl):
        return 'green'
    return 'pending'


def fetch_checks(repo, sha):
    rc, out, err = run(['gh', 'api', f'repos/{repo}/commits/{sha}/check-runs?per_page=100',
                        '--jq', '[.check_runs[] | {id, name, status, conclusion}]'], GH_SEC)
    if rc != 0:
        raise ObsError('ci', f'gh check-runs {sha[:7]}: {err[:200]}')
    try:
        return json.loads(out or '[]')
    except ValueError:
        raise ObsError('ci', 'gh devolvió JSON inválido')


def ci_of(repo, sha, cache, fetch=fetch_checks):
    """(resultado, checks en rojo). Solo se cachea `green`: un rojo puede pasar a verde con un re-run."""
    if sha in cache and cache[sha].get('ci') == 'green':
        return 'green', []
    checks = latest_per_name(fetch(repo, sha))
    res = classify_checks(checks)
    red = sorted({c.get('name') for c in checks if (c.get('conclusion') or '').lower() in CI_RED})
    if res == 'green':
        cache[sha] = {'ci': res}
    else:
        cache.pop(sha, None)
    return res, red


def ci_for_head(repo, head, older, cache, fetch=fetch_checks):
    """CI del head. Si el head no tiene checks (filtro `paths`, merge sin CI de push), hereda la del commit
    más reciente con checks de `older` (`ci_fallback_shas`: del más nuevo al más viejo)."""
    res, red = ci_of(repo, head, cache, fetch)
    if res != 'none':
        return res, red
    for sha in older[:CI_WALK_MAX]:
        r2, red2 = ci_of(repo, sha, cache, fetch)
        if r2 == 'none':
            continue
        return {'green': 'green_inherited', 'red': 'red'}.get(r2, 'pending'), red2
    return 'none', []


def strict_ci(repo, sha):
    """CI de un commit consultada ahora, sin caché. Un verde exige al menos un check con éxito, no solo saltados."""
    checks = latest_per_name(fetch_checks(repo, sha))
    res = classify_checks(checks)
    if res == 'green' and not any((c.get('conclusion') or '').lower() == 'success' for c in checks):
        return 'skipped'
    return res


def proven_ci(repo, mirror, head):
    """CI que vale para abrir a mano: (resultado, commit del que sale). Sin checks propios, el head solo hereda de
    un padre con su mismo árbol que ya contenga la base: ahí el merge que prueba la CI de `pull_request` es ese árbol."""
    res = strict_ci(repo, head)
    if res != 'none':
        return res, head
    tree, *parents = git(mirror, 'show', '-s', '--format=%T %P', head).split()
    for src in reversed(parents):
        if git(mirror, 'show', '-s', '--format=%T', src).strip() != tree or not is_ancestor(mirror, parents[0], src):
            continue
        res = strict_ci(repo, src)
        if res != 'none':
            return 'green_same_tree' if res == 'green' else res, src
    return 'none', None


def ci_fallback_shas(items, head):
    """Commits de los que hereda CI un head sin checks, del más nuevo al más viejo: cada commit de primer padre
    sin desplegar y, tras cada merge de PR, el head del PR (2.º padre), donde corre la CI de `pull_request`."""
    out = []
    for it in reversed(items):
        if it['sha'] != head:
            out.append(it['sha'])
        if it.get('prHead'):
            out.append(it['prHead'])
    return out


def parse_log(out):
    """`git log --first-parent --format=%H%x1f%ct%x1f%P%x1f%s` → ítems del más viejo al más nuevo."""
    items = []
    for line in out.splitlines():
        parts = line.split('\x1f')
        if len(parts) != 4:
            continue
        sha, ct, parents, subject = parts
        m = MERGE_RE.match(subject)
        if m and len(parents.split()) == 2:
            nm = NSS_RE.search(m.group(2))
            items.append({'kind': 'pr', 'number': int(m.group(1)), 'branch': m.group(2), 'sha': sha,
                          'prHead': parents.split()[1], 'nss': f'NSS-{nm.group(1)}' if nm else None,
                          'ts': int(ct), 'subject': subject})
        else:
            items.append({'kind': 'direct', 'sha': sha, 'ts': int(ct), 'subject': subject[:120]})
    items.reverse()
    return items


def item_key(it):
    return f"pr:{it['number']}" if it['kind'] == 'pr' else f"commit:{it['sha']}"


def observe_repo(rcfg, prev_prod, cache, batch_head=None):
    """Observación de un repo. Lanza ObsError. `batch_head`: head del lote para saber si ya está desplegado."""
    repo, mirror, branch = rcfg['repo'], rcfg['mirror'], rcfg['branch']
    sync_mirror(repo, mirror)
    head = git(mirror, 'rev-parse', f'refs/heads/{branch}').strip()
    prod, prod_note = read_prod(rcfg['prod'], prev_prod)
    if not is_ancestor(mirror, prod, head):
        return {'repo': repo, 'head': head, 'prodSha': prod, 'diverged': True, 'items': []}
    items = parse_log(git(mirror, 'log', '--first-parent', '--format=%H%x1f%ct%x1f%P%x1f%s', f'{prod}..{head}'))
    obs = {'repo': repo, 'head': head, 'prodSha': prod, 'prodNote': prod_note, 'diverged': False, 'items': items,
           'ci': None, 'red': []}
    if items:
        obs['ci'], obs['red'] = ci_for_head(repo, head, ci_fallback_shas(items, head), cache)
    if batch_head:
        obs['batchHeadDeployed'] = prod_note is None and is_ancestor(mirror, batch_head, prod)
    return obs


# ---------------------------------------------------------------- BD (solo lectura)
def sql_str(s):
    return "'" + str(s).replace("'", "''") + "'"


def read_issue(cfg, batch, rule_key=None):
    """Estado de la tarea del lote desde la BD. Solo lectura."""
    co, iid, agent = cfg['companyId'], batch['issueId'], cfg['agentId']
    if not UUID_RE.match(iid or ''):
        return None
    rows = q(f"select status, coalesce(assignee_agent_id::text,'') from issues where id='{iid}'")
    if not rows:
        return None
    status, assignee = rows[0]
    live = bool(q(f"""select 1 from heartbeat_runs where company_id='{co}' and status in {ACTIVE_RUN}
                      and coalesce(issue_id::text, context_snapshot->>'issueId')='{iid}'
                      union select 1 from agent_wakeup_requests where company_id='{co}' and status in {PENDING_WAKE}
                      and payload->>'issueId'='{iid}' limit 1"""))
    woke = float(batch.get('wokeAt') or 0)
    last = q(f"""select id::text, status, extract(epoch from finished_at)::bigint from heartbeat_runs
                 where company_id='{co}' and agent_id='{agent}' and finished_at is not null
                 and coalesce(issue_id::text, context_snapshot->>'issueId')='{iid}'
                 order by finished_at desc limit 1""")
    run_after = bool(q(f"""select 1 from heartbeat_runs where company_id='{co}' and agent_id='{agent}'
                           and coalesce(issue_id::text, context_snapshot->>'issueId')='{iid}'
                           and created_at > to_timestamp({woke}) limit 1"""))
    progress = bool(q(f"""select 1 from issue_comments where issue_id='{iid}' and deleted_at is null
                          and author_agent_id='{agent}' and body like {sql_str(PROGRESS_PREFIX + '%')}
                          and created_at > to_timestamp({woke}) limit 1"""))
    # Un comentario anterior al último run del agente en la tarea ya lo vio ese run (un comentario del
    # propietario despierta por sí solo al assignee): solo cuentan los posteriores.
    last_start = q(f"""select coalesce(extract(epoch from max(created_at)), 0) from heartbeat_runs
                       where company_id='{co}' and agent_id='{agent}'
                       and coalesce(issue_id::text, context_snapshot->>'issueId')='{iid}'""")
    since = max(float(batch.get('lastOwnerCommentAt') or batch.get('createdAt') or 0), float(last_start[0][0]))
    owner = q(f"""select id::text, extract(epoch from created_at) from issue_comments where issue_id='{iid}'
                  and deleted_at is null and author_user_id={sql_str(cfg['ownerUserId'])} and author_agent_id is null
                  and body not like {sql_str(DETECTOR_PREFIX + '%')} and created_at > to_timestamp({since})
                  order by created_at""")
    decisions = []
    for did, dstatus, chosen, meta, created in q(f"""
            select id::text, status, coalesce(chosen_option_id,''), coalesce(metadata::text,'{{}}'),
                   extract(epoch from created_at) from decisions
            where company_id='{co}' and rule_key='{rule_key or RULE_KEY}'
              and (origin_issue_id='{iid}' or metadata->>'issueId'='{iid}') order by created_at desc"""):
        try:
            meta = json.loads(meta)
        except ValueError:
            meta = {}
        decisions.append({'id': did, 'status': dstatus, 'chosen': chosen or None, 'heads': meta.get('heads') or {},
                          'verdict': meta.get('verdict'), 'afterDeployChecks': meta.get('afterDeployChecks'),
                          'createdAt': float(created)})
    busy = bool(q(f"select 1 from heartbeat_runs where company_id='{co}' and agent_id='{agent}' and status in {ACTIVE_RUN} limit 1"))
    return {'status': status, 'assignee': assignee or None, 'live': live, 'runAfterWoke': run_after,
            'lastRun': {'id': last[0][0], 'status': last[0][1], 'finishedAt': float(last[0][2])} if last else None,
            'progress': progress, 'ownerComments': [(i, float(t)) for i, t in owner], 'decisions': decisions,
            'agentBusy': busy}


def decision_title(did):
    rows = q(f"select title from decisions where id='{did}'")
    return rows[0][0] if rows else ''


def nss_titles(cfg, idents):
    idents = sorted({i for i in idents if i and re.fullmatch(r'NSS-\d+', i)})
    if not idents:
        return {}
    rows = q(f"""select identifier, title from issues where company_id='{cfg['companyId']}'
                 and identifier in ({','.join(sql_str(i) for i in idents)})""")
    return {i: t for i, t in rows}


# ---------------------------------------------------------------- lógica pura
def heads_changed(cur, ref):
    """¿Algún repo con cambios pendientes tiene un head distinto del de referencia? Un repo que ya no tiene
    cambios (desplegado) no cuenta como cambio."""
    ref = ref or {}
    return any(ref.get(r) != h for r, h in cur.items())


def batch_heads(batch):
    return {r: v['head'] for r, v in (batch.get('repos') or {}).items()}


def ci_ready(obs):
    """Todos los repos con cambios tienen CI verde, o sin CI/pendiente más allá de `ciStuckMin`."""
    for r in obs['heads']:
        c = obs['ci'].get(r)
        if c in CI_OK or (c in CI_WAITING and obs['ciStuck'].get(r)):
            continue
        return False
    return True


def settled(obs, now, cfg):
    return obs['lastItemTs'] is not None and now - obs['lastItemTs'] >= cfg['settleMin'] * 60


def decide_batch(batch, obs, now, cfg, manual=False):
    """Acción del detector para un proyecto: (action, reason).
    action ∈ none | open | deployed | discarded | invalidate | owner_followup | extend | rewake | reported.
    `obs`: heads/ci/ciStuck/nItems/firstItemTs/lastItemTs/deployed de la observación y `issue` de `read_issue`.
    `manual`: apertura pedida por el propietario; omite el mínimo de tamaño/edad y exige `obs['provenCi']` en verde
    en todos los repos, sin la excepción de `ciStuck`."""
    if not batch:
        if not obs['heads']:
            return 'none', 'no_items'
        ci = obs['provenCi'] if manual else obs['ci']
        if any(ci.get(r) == 'red' for r in obs['heads']):
            return 'none', 'ci_red'
        big = obs['nItems'] >= cfg['minItems'] or now - obs['firstItemTs'] >= cfg['maxAgeHours'] * 3600
        if not big and not manual:
            return 'none', 'below_threshold'
        if not settled(obs, now, cfg):
            return 'none', 'settling'
        if manual:
            if any(ci.get(r) not in CI_PROVEN for r in obs['heads']):
                return 'none', 'ci_not_proven'
            return 'open', 'manual'
        if not ci_ready(obs):
            return 'none', 'ci_wait'
        return 'open', 'threshold'
    phase = batch.get('phase')
    if phase == 'creating':
        return 'open', 'resume_creating'
    iss = obs.get('issue')
    if iss is None:
        return 'none', 'issue_unreadable'
    decisions = iss['decisions']
    if obs.get('deployed'):
        return 'deployed', 'prod_contains_batch'
    if phase != 'discarded':
        closed = batch.get('closedDecisions') or []
        d = decisions[0] if decisions else None
        if d and d['status'] == 'decided' and d['chosen'] == 'discard' and d['id'] not in closed:
            return 'discarded', f"decision:{d['id']}"
        if iss['status'] == 'cancelled':
            return 'discarded', 'issue_cancelled'
    for d in decisions:
        if d['status'] == 'open' and heads_changed(obs['heads'], d['heads']):
            return 'invalidate', d['id']
    if iss['ownerComments'] and not iss['live']:
        return 'owner_followup', iss['ownerComments'][-1][0]
    if phase in ('reported', 'discarded'):
        ref = batch.get('reviewedHeads') if phase == 'reported' else batch.get('discardedHeads')
        if not heads_changed(obs['heads'], ref):
            return 'none', phase
        if any(obs['ci'].get(r) == 'red' for r in obs['heads']):
            return 'none', 'ci_red'
        if not settled(obs, now, cfg):
            return 'none', 'settling'
        if not ci_ready(obs):
            return 'none', 'ci_wait'
        if iss['live']:
            return 'none', 'run_live'
        if now - float(batch.get('lastExtendAt') or 0) < cfg['minExtendIntervalMin'] * 60:
            return 'none', 'extend_interval'
        return 'extend', 'reopen' if phase == 'discarded' else 'new_items'
    if phase == 'reviewing':
        bh = batch_heads(batch)
        for d in decisions:  # cualquier estado: una Decisión ya invalidada también cierra la revisión de esos heads
            if d['heads'] == bh:
                return 'reported', d['id']
        if iss['live']:
            return 'none', 'run_live'
        if batch.get('stalledHeads') == bh:
            return 'none', 'stalled'
        last = iss['lastRun']
        woke = float(batch.get('wokeAt') or 0)
        if last and last['finishedAt'] > woke:
            return 'rewake', 'progress' if iss['progress'] else 'no_progress'
        if not iss['runAfterWoke'] and now - woke >= NO_RUN_RETRY_SEC and int(batch.get('wakeRetries') or 0) < WAKE_RETRY_MAX:
            return 'rewake', 'no_run'
        return 'none', 'waiting_run'
    return 'none', f'phase:{phase}'


def batch_alerts(name, batch, obs, now, cfg):
    """Alertas del lote (no acciones): lista de (identificador, motivo, nota)."""
    out = []
    ident = (batch or {}).get('identifier') or name
    for r in obs['heads']:
        c = obs['ci'].get(r)
        if c == 'red':
            out.append((name, 'batch_ci_red', f"{r}@{obs['heads'][r][:7]}: {', '.join(obs['red'].get(r) or []) or 'checks en rojo'}"))
        elif c in CI_WAITING and obs['ciStuck'].get(r):
            out.append((name, 'batch_ci_stuck', f"{r}@{obs['heads'][r][:7]}: CI {c} más de {cfg['ciStuckMin']} min"))
    if not batch or batch.get('phase') != 'reviewing':
        return out
    iss = obs.get('issue') or {}
    bh = batch_heads(batch)
    if batch.get('stalledHeads') == bh:
        out.append((ident, 'batch_no_verdict', f'{NO_PROGRESS_MAX + 1} runs sin progreso ni Decisión'))
        return out
    woke = float(batch.get('wokeAt') or 0)
    last = iss.get('lastRun')
    if last and last['finishedAt'] > woke and last['status'] in ('failed', 'timed_out'):
        out.append((ident, 'batch_agent_stuck', f"último run {last['status']}"))
    elif int(batch.get('wakeRetries') or 0) >= WAKE_RETRY_MAX and not iss.get('runAfterWoke'):
        out.append((ident, 'batch_agent_stuck', 'el despertar no genera run'))
    elif (iss.get('status') == 'todo' and not iss.get('live') and not iss.get('agentBusy')
          and now - woke >= AGENT_STUCK_MIN * 60):
        out.append((ident, 'batch_agent_stuck', f'en todo {int((now - woke) // 60)} min sin run'))
    return out


def notice_for(name, batch, obs):
    """Aviso para Resumen del día desde la Decisión abierta vigente del lote."""
    if not batch or not obs.get('issue'):
        return None
    for d in obs['issue']['decisions']:
        if d['status'] != 'open' or heads_changed(obs['heads'], d['heads']) or d['verdict'] not in VERDICTS:
            continue
        heads = ', '.join(f"{r.split('/')[-1]}@{h[:7]}" for r, h in sorted(d['heads'].items()))
        return {'id': f"iqa:{d['id']}", 'severity': 'info' if d['verdict'] == 'LISTO' else 'high',
                'identifier': batch.get('identifier'), 'titleAmbient': NOTICE_AMBIENT[d['verdict']],
                'title': f"{d.get('title') or name} ({batch.get('identifier')})", 'note': heads}
    return None


# ---------------------------------------------------------------- textos
def item_label(it):
    if it['kind'] == 'pr':
        return f"#{it['number']}" + (f" ({it['nss']})" if it.get('nss') else '')
    return f"commit {it['sha'][:7]} «{it['subject'][:60]}»"


def describe(name, repos, titles, token):
    lines = [f'Cambios mergeados en la rama principal de **{name}** y sin desplegar.', '',
             '| tipo | PR/commit | NSS | repo | título NSS | URL |', '|---|---|---|---|---|---|']
    for repo, v in repos.items():
        for it in v['items']:
            if it['kind'] == 'pr':
                url = f"https://github.com/{repo}/pull/{it['number']}"
                lines.append(f"| PR | #{it['number']} | {it.get('nss') or '—'} | {repo} | "
                             f"{(titles.get(it.get('nss')) or it['branch']).replace('|', '/')} | {url} |")
            else:
                url = f"https://github.com/{repo}/commit/{it['sha']}"
                lines.append(f"| commit | {it['sha'][:7]} | — | {repo} | {it['subject'].replace('|', '/')} | {url} |")
    lines += ['', '| repo | prod | head | CI |', '|---|---|---|---|']
    for repo, v in repos.items():
        lines.append(f"| {repo} | {v['prodSha'][:12]} | {v['head'][:12]} | {v['ci']} |")
    lines += ['', 'Tarea de lote del detector. Sigue tu HEARTBEAT.md.', f'<!-- {token} -->']
    return '\n'.join(lines)


def snapshot_repos(project_obs):
    return {r: {'prodSha': o['prodSha'], 'head': o['head'], 'ci': o['ci'],
                'items': [{k: it[k] for k in ('kind', 'number', 'nss', 'sha', 'ts', 'subject', 'branch') if k in it}
                          for it in o['items']]}
            for r, o in project_obs.items() if o['items']}


def extend_comment(batch, new_repos, reopen):
    old_keys = {item_key(it) for v in (batch.get('repos') or {}).values() for it in v['items']}
    old_heads = batch.get('discardedHeads' if reopen else 'reviewedHeads') or batch_heads(batch)
    parts, new = [], []
    for r, v in new_repos.items():
        if old_heads.get(r) != v['head']:
            parts.append(f"{r} {(old_heads.get(r) or 'prod')[:7]}→{v['head'][:7]}")
        new += [item_label(it) for it in v['items'] if item_key(it) not in old_keys]
    head = 'Lote reabierto tras descarte' if reopen else 'Lote ampliado'
    return (f"{DETECTOR_PREFIX} {head}: {'; '.join(parts)}; nuevos: {', '.join(new) or '—'}. "
            'Revisa solo lo nuevo y sus interacciones con lo ya revisado (documento informe).')


# ---------------------------------------------------------------- aplicación
def patch_issue(cfg, iid, body):
    code, resp = api(cfg, 'PATCH', f'/api/issues/{iid}', body)
    if not 200 <= code < 300:
        raise RuntimeError(f'PATCH {iid}: {code} {str(resp)[:200]}')


def cancel_decision(cfg, did):
    code, resp = api(cfg, 'POST', f'/api/decisions/{did}/cancel', {})
    if not 200 <= code < 300 and code != 409:
        raise RuntimeError(f'cancel {did}: {code} {str(resp)[:200]}')


def apply_action(cfg, name, batch, action, reason, obs, project_obs, now, state):
    """Ejecuta la acción (solo con `enabled`). Devuelve el lote actualizado (None = borrado)."""
    agent = cfg['agentId']
    iss = obs.get('issue') or {}
    if action == 'open':
        if not batch:
            batch = {'token': f'iqa-batch:{name}:{int(now)}', 'phase': 'creating', 'createdAt': now,
                     'repos': snapshot_repos(project_obs)}
            state['batches'][name] = batch
            save(state)
        rows = q(f"""select id::text, identifier from issues where company_id='{cfg['companyId']}'
                     and description like {sql_str('%<!-- ' + batch['token'] + ' -->%')} limit 1""")
        if rows:
            batch['issueId'], batch['identifier'] = rows[0]
        else:
            repos = batch['repos']
            titles = nss_titles(cfg, [it.get('nss') for v in repos.values() for it in v['items']])
            n = sum(len(v['items']) for v in repos.values())
            code, resp = api(cfg, 'POST', f"/api/companies/{cfg['companyId']}/issues", {
                'title': f'QA integración {name}: {n} cambios sin desplegar',
                'description': describe(name, repos, titles, batch['token']),
                'status': 'todo', 'priority': 'medium', 'assigneeAgentId': agent})
            if not 200 <= code < 300 or not isinstance(resp, dict):
                raise RuntimeError(f'POST issue: {code} {str(resp)[:200]}')
            batch['issueId'], batch['identifier'] = resp['id'], resp.get('identifier')
        batch.update(phase='reviewing', wokeAt=now, lastExtendAt=now, noProgressRuns=0, wakeRetries=0)
        return batch
    iid = batch['issueId']
    if action == 'deployed':
        for d in iss.get('decisions') or []:
            if d['status'] == 'open':
                cancel_decision(cfg, d['id'])
        teardown_preview(name)
        checks = after_deploy_checks(batch, iss)
        if checks:
            heads = ', '.join(f"{r}@{h[:7]}" for r, h in sorted(batch_heads(batch).items()))
            patch_issue(cfg, iid, {'status': 'todo', 'assigneeAgentId': agent, 'comment': (
                f'{DETECTOR_PREFIX} Lote desplegado en producción ({heads}). Publica las {checks} comprobaciones '
                '«Al desplegar» como Decisión `iqa.post_deploy` (playbook, sección 12).')})
            state['postDeploy'][batch['identifier']] = {
                'issueId': iid, 'identifier': batch['identifier'], 'project': name, 'heads': batch_heads(batch),
                'checks': checks, 'wokeAt': now, 'createdAt': now, 'noProgressRuns': 0, 'wakeRetries': 0}
        elif iss.get('status') not in ('done', 'cancelled') and not iss.get('live'):
            patch_issue(cfg, iid, {'status': 'done'})
        return None
    if action == 'discarded':
        did = reason.split(':', 1)[1] if reason.startswith('decision:') else None
        dec = next((d for d in iss['decisions'] if d['id'] == did), None)
        for d in iss['decisions']:
            if d['status'] == 'open':
                cancel_decision(cfg, d['id'])
        if iss['status'] != 'cancelled':
            patch_issue(cfg, iid, {'status': 'cancelled'})
        batch['discardedHeads'] = dict(dec['heads']) if dec else batch_heads(batch)
        batch['closedDecisions'] = (batch.get('closedDecisions') or []) + ([did] if did else [])
        batch['phase'] = 'discarded'
        teardown_preview(name)
        return batch
    if action == 'invalidate':
        cancel_decision(cfg, reason)
        return batch
    if action == 'owner_followup':
        patch_issue(cfg, iid, {'status': 'todo', 'assigneeAgentId': agent})
        batch['lastOwnerCommentAt'] = iss['ownerComments'][-1][1]
        if batch.get('phase') == 'reviewing':
            batch['wokeAt'] = now
        return batch
    if action == 'extend':
        repos = snapshot_repos(project_obs)
        text = extend_comment(batch, repos, reason == 'reopen')
        patch_issue(cfg, iid, {'status': 'todo', 'assigneeAgentId': agent, 'comment': text})
        batch.update(repos=repos, phase='reviewing', wokeAt=now, lastExtendAt=now, noProgressRuns=0,
                     wakeRetries=0, stalledHeads=None)
        return batch
    if action == 'rewake':
        if reason == 'no_run':
            patch_issue(cfg, iid, {'assigneeAgentId': None})
            patch_issue(cfg, iid, {'assigneeAgentId': agent, 'status': 'todo'})
            batch['wakeRetries'] = int(batch.get('wakeRetries') or 0) + 1
            batch['wokeAt'] = now
            return batch
        n = 0 if reason == 'progress' else int(batch.get('noProgressRuns') or 0) + 1
        batch['noProgressRuns'] = n
        if n > NO_PROGRESS_MAX:
            batch['stalledHeads'] = batch_heads(batch)
            return batch
        bh = ', '.join(f"{r}@{h[:7]}" for r, h in sorted(batch_heads(batch).items()))
        patch_issue(cfg, iid, {'status': 'todo', 'assigneeAgentId': agent,
                               'comment': f'{DETECTOR_PREFIX} Continúa el lote: falta la Decisión para los heads {bh}.'})
        batch.update(wokeAt=now, wakeRetries=0)
        return batch
    if action == 'reported':
        batch.update(phase='reported', reviewedHeads=batch_heads(batch), decisionId=reason,
                     reviewedKeys=[item_key(it) for v in batch['repos'].values() for it in v['items']])
        return batch
    return batch


def teardown_preview(name):
    """Apaga el preview que el agente dejó levantado para el propietario (playbook 5b). Solo actúa sobre
    lo que describe `previews/<name>.json`: un run de `opptests-qa-preview` o un PID cuyo cwd está en
    `~/pt-scratch/iqa-*`. Nunca lanza excepción: un fallo se registra y el fichero se conserva."""
    path = sp(os.path.join('previews', f'{name}.json'))
    try:
        with open(path) as f:
            pv = json.load(f)
    except FileNotFoundError:
        return
    except ValueError:
        log(f'{name}: preview: fichero inválido')
        return
    ok = True
    if pv.get('kind') == 'opptests' and re.fullmatch(r'[\w-]+', str(pv.get('runId') or '')):
        rc, _, err = run([PREVIEW_BIN, 'down', pv['runId']], 600)
        ok = rc == 0 or 'already' in err
    elif pv.get('kind') == 'periklos':
        wt = os.path.realpath(str(pv.get('worktree') or ''))
        if not re.fullmatch(re.escape(SCRATCH) + r'/iqa-[\w-]+', wt):
            log(f'{name}: preview: worktree fuera de {SCRATCH}: {wt}')
            return
        pid = int(pv.get('pid') or 0)
        try:
            if pid and os.path.realpath(os.readlink(f'/proc/{pid}/cwd')).startswith(wt):
                os.killpg(os.getpgid(pid), 15)
        except (OSError, ValueError):
            pass
        if os.path.isdir(wt):
            rc, _, err = run(['git', '-C', PATH_TIMES, 'worktree', 'remove', '--force', wt], 120)
            ok = rc == 0
    if ok:
        os.remove(path)
    log(f'{name}: preview {"apagado" if ok else "NO apagado"}')


def save(state):
    atomic_write(sp('state.json'), state)


# ---------------------------------------------------------------- pasada
def observe_project(cfg, name, pcfg, state, batch, now):
    """Observa todos los repos del proyecto. Devuelve (project_obs, obs) o lanza ObsError."""
    pstate = state['projects'].setdefault(name, {})
    prev_prod = pstate.get('prod') or {}
    seen = pstate.setdefault('headSeenAt', {})
    bheads = batch_heads(batch) if batch and batch.get('phase') != 'creating' else {}
    project_obs = {}
    for rcfg in pcfg['repos']:
        o = observe_repo(rcfg, prev_prod.get(rcfg['repo']), state['ciCache'], bheads.get(rcfg['repo']))
        if o['diverged']:
            raise ObsError('diverged', f"{rcfg['repo']}: prod {o['prodSha'][:12]} no es ancestro de {o['head'][:12]}")
        project_obs[rcfg['repo']] = o
    pstate['prod'] = {r: o['prodSha'] for r, o in project_obs.items()}
    heads = {r: o['head'] for r, o in project_obs.items() if o['items']}
    for r, h in heads.items():
        if seen.get(r, {}).get('head') != h:
            seen[r] = {'head': h, 'at': now}
    items = [it for o in project_obs.values() for it in o['items']]
    obs = {
        'heads': heads,
        'ci': {r: project_obs[r]['ci'] for r in heads},
        'red': {r: project_obs[r]['red'] for r in heads},
        'ciStuck': {r: now - seen[r]['at'] >= cfg['ciStuckMin'] * 60 for r in heads},
        'nItems': len(items),
        'firstItemTs': min((it['ts'] for it in items), default=None),
        'lastItemTs': max((it['ts'] for it in items), default=None),
        'deployed': bool(bheads) and all(project_obs.get(r, {}).get('batchHeadDeployed') for r in bheads),
        'prod': pstate['prod'],
        'issue': None,
    }
    if batch and batch.get('phase') != 'creating' and batch.get('issueId'):
        obs['issue'] = read_issue(cfg, batch)
        for d in (obs['issue'] or {}).get('decisions', []):
            if d['status'] == 'open':
                d['title'] = decision_title(d['id'])
    return project_obs, obs


def set_alert(state, seen_keys, out, ident, reason, note, now):
    key = f'{ident}:{reason}'
    seen_keys.add(key)
    since = state['alerts'].setdefault(key, now)
    out.append({'identifier': ident, 'kind': 'batch', 'reason': reason, 'sinceAt': iso(since), 'note': note})


POST_RULE_KEY = 'iqa.post_deploy'


def after_deploy_checks(batch, iss):
    """Comprobaciones «Al desplegar» del veredicto de los heads desplegados (0 si no hay)."""
    ref = batch.get('reviewedHeads') or batch_heads(batch)
    for d in iss.get('decisions') or []:
        if d['heads'] == ref:
            try:
                return max(0, int(d.get('afterDeployChecks') or 0))
            except (TypeError, ValueError):
                return 0
    return 0


def decide_post_deploy(entry, iss, now):
    """Tarea de lote ya desplegada con comprobaciones pendientes en producción. Se cierra cuando el
    propietario responde la Decisión `iqa.post_deploy` (o caduca); hasta entonces sigue abierta."""
    if iss is None:
        return 'none', 'issue_unreadable'
    if iss['status'] == 'cancelled':
        return 'forget', 'issue_cancelled'
    decisions = iss['decisions']
    if any(d['status'] in ('decided', 'dismissed', 'expired') for d in decisions):
        return 'close', 'answered'
    if any(d['status'] == 'open' for d in decisions):
        return 'none', 'waiting_owner'
    if iss['live'] or entry.get('stalled'):
        return 'none', 'run_live' if iss['live'] else 'stalled'
    last = iss['lastRun']
    woke = float(entry.get('wokeAt') or 0)
    if last and last['finishedAt'] > woke:
        return 'rewake', 'no_decision'
    if not iss['runAfterWoke'] and now - woke >= NO_RUN_RETRY_SEC and int(entry.get('wakeRetries') or 0) < WAKE_RETRY_MAX:
        return 'rewake', 'no_run'
    return 'none', 'waiting_run'


def apply_post_deploy(cfg, entry, iss, action, reason, now):
    """Devuelve True cuando la entrada se puede olvidar."""
    iid, agent = entry['issueId'], cfg['agentId']
    if action == 'forget':
        return True
    if action == 'close':
        if iss['status'] not in ('done', 'cancelled') and not iss['live']:
            patch_issue(cfg, iid, {'status': 'done', 'comment': f'{DETECTOR_PREFIX} Comprobaciones tras el despliegue respondidas: lote cerrado.'})
        return True
    if reason == 'no_run':
        patch_issue(cfg, iid, {'assigneeAgentId': None})
        patch_issue(cfg, iid, {'assigneeAgentId': agent, 'status': 'todo'})
        entry['wakeRetries'] = int(entry.get('wakeRetries') or 0) + 1
    else:
        entry['noProgressRuns'] = int(entry.get('noProgressRuns') or 0) + 1
        if entry['noProgressRuns'] > NO_PROGRESS_MAX:
            entry['stalled'] = True
            return False
        patch_issue(cfg, iid, {'status': 'todo', 'assigneeAgentId': agent, 'comment':
                               f'{DETECTOR_PREFIX} Falta la Decisión `iqa.post_deploy` con las comprobaciones «Al desplegar».'})
    entry['wokeAt'] = now
    return False


def batch_status(batch, obs, action, reason, acted):
    """Entrada de un proyecto en `status.json`."""
    b = batch or {}
    return {
        'identifier': b.get('identifier'), 'issueId': b.get('issueId'), 'phase': b.get('phase'), 'heads': batch_heads(b),
        'items': sum(len(v['items']) for v in b.get('repos', {}).values()),
        'pending': {'heads': obs['heads'], 'items': obs['nItems'], 'ci': obs['ci']}, 'prod': obs['prod'],
        'plannedAction': action, 'reason': reason, 'acted': acted,
    }


def run_pass(cfg, now=None, apply=True):
    now = now or time.time()
    start = time.monotonic()
    state = load_state()
    unattended, notices, batches_status, seen_keys = [], [], {}, set()
    for name, pcfg in cfg['projects'].items():
        if time.monotonic() - start > PASS_BUDGET_SEC:
            log(f'{name}: pasada abortada por tiempo')
            break
        pstate = state['projects'].setdefault(name, {})
        batch = state['batches'].get(name)
        try:
            project_obs, obs = observe_project(cfg, name, pcfg, state, batch, now)
            pstate['fails'] = 0
        except ObsError as e:
            pstate['fails'] = int(pstate.get('fails') or 0) + 1
            log(f'{name}: {e.kind}: {e}')
            reason = {'diverged': 'batch_prod_diverged', 'config': 'batch_config', 'ci': 'batch_ci_unreadable'}.get(
                e.kind, 'batch_prod_unreadable')
            if e.kind in ('diverged', 'config') or pstate['fails'] >= FAIL_ALERT_AFTER:
                set_alert(state, seen_keys, unattended, name, reason, str(e)[:300], now)
            if batch:
                batches_status[name] = {'identifier': batch.get('identifier'), 'phase': batch.get('phase'),
                                        'heads': batch_heads(batch), 'error': str(e)[:300]}
            continue
        except RuntimeError as e:  # psql
            log(f'{name}: bd: {e}')
            continue
        action, reason = decide_batch(batch, obs, now, cfg)
        acted = None
        if apply and cfg['enabled'] and action not in ('none',):
            try:
                new_batch = apply_action(cfg, name, batch, action, reason, obs, project_obs, now, state)
                acted = True
            except RuntimeError as e:
                log(f'{name}: {action}: {e}')
                set_alert(state, seen_keys, unattended, batch.get('identifier') if batch else name,
                          'batch_action_failed', f'{action}: {str(e)[:250]}', now)
                new_batch, acted = batch, False
            if new_batch is None:
                state['batches'].pop(name, None)
            else:
                state['batches'][name] = new_batch
            batch = new_batch
            log(f'{name}: {action} ({reason}) {"ok" if acted else "FALLO"}')
        for ident, why, note in batch_alerts(name, batch, obs, now, cfg):
            set_alert(state, seen_keys, unattended, ident, why, note, now)
        n = notice_for(name, batch, obs)
        if n:
            notices.append(n)
        batches_status[name] = batch_status(batch, obs, action, reason, acted)
    for ident, entry in list(state['postDeploy'].items()):
        try:
            iss = read_issue(cfg, entry, POST_RULE_KEY)
        except RuntimeError as e:
            log(f'{ident}: bd: {e}')
            continue
        action, reason = decide_post_deploy(entry, iss, now)
        if apply and cfg['enabled'] and action != 'none':
            try:
                if apply_post_deploy(cfg, entry, iss, action, reason, now):
                    del state['postDeploy'][ident]
                log(f'{ident}: post-deploy {action} ({reason}) ok')
            except RuntimeError as e:
                log(f'{ident}: post-deploy {action}: {e}')
                set_alert(state, seen_keys, unattended, ident, 'batch_action_failed', f'{action}: {str(e)[:250]}', now)
        if entry.get('stalled'):
            set_alert(state, seen_keys, unattended, ident, 'batch_no_verdict', 'sin Decisión de comprobaciones tras el despliegue', now)
        for d in (iss or {}).get('decisions', []):
            if d['status'] == 'open':
                notices.append({'id': f"iqa:{d['id']}", 'severity': 'high', 'identifier': ident,
                                'titleAmbient': 'Comprobar tras el despliegue',
                                'title': f"{decision_title(d['id']) or entry['project']} ({ident})",
                                'note': f"{entry['checks']} comprobaciones en producción"})
                break
    for key in list(state['alerts']):
        if key not in seen_keys:
            del state['alerts'][key]
    if len(state['ciCache']) > 500:
        state['ciCache'] = dict(list(state['ciCache'].items())[-300:])
    state['lastTickAt'] = now
    status = {'lastTickAt': iso(now), 'enabled': bool(cfg['enabled']), 'unattended': unattended,
              'notices': notices, 'batches': batches_status}
    if apply:
        save(state)
        atomic_write(sp('status.json'), status)
    return status


# ---------------------------------------------------------------- apertura manual
def expected_heads(pcfg, values):
    """`<repo>=<SHA>` → {repo: sha}. Exige exactamente los repos configurados del proyecto, una vez cada uno."""
    out = {}
    for v in values:
        repo, _, sha = v.partition('=')
        if not SHA_RE.fullmatch(sha):
            raise ValueError(f'--expect-head {v!r}: se espera <repo>=<SHA de 40 hex>')
        if repo in out:
            raise ValueError(f'--expect-head repetido: {repo}')
        out[repo] = sha
    repos = {r['repo'] for r in pcfg['repos']}
    if set(out) != repos:
        raise ValueError(f"--expect-head exige exactamente estos repos: {', '.join(sorted(repos))}")
    return out


def run_open(cfg, name, expected):
    """Abre el lote de un proyecto (con el lock tomado). Un aborto previo a la creación no escribe nada; si falla la
    creación, el lote queda en `creating` y la siguiente pasada lo retoma por su token, sin duplicar la tarea."""
    def aborted(reason, **extra):
        return {'opened': False, 'project': name, 'reason': reason, **extra}

    now = time.time()
    state = load_state()
    batch = state['batches'].get(name)
    if batch:
        return aborted('batch_exists', phase=batch.get('phase'), identifier=batch.get('identifier'))
    pcfg = cfg['projects'][name]
    try:
        project_obs, obs = observe_project(cfg, name, pcfg, state, None, now)
        actual = {r: o['head'] for r, o in project_obs.items()}
        if actual != expected:
            return aborted('head_changed', expected=expected, actual=actual)
        proof = {r['repo']: proven_ci(r['repo'], r['mirror'], obs['heads'][r['repo']])
                 for r in pcfg['repos'] if r['repo'] in obs['heads']}
    except ObsError as e:
        return aborted(f'observation_{e.kind}', detail=str(e)[:300])
    obs['provenCi'] = {r: res for r, (res, _) in proof.items()}
    action, reason = decide_batch(None, obs, now, cfg, manual=True)
    if action != 'open':
        return aborted(reason, ci=proof)
    try:
        batch = apply_action(cfg, name, None, action, reason, obs, project_obs, now, state)
    except RuntimeError as e:
        return aborted('create_failed', phase='creating', detail=str(e)[:300])
    save(state)
    try:
        with open(sp('status.json')) as f:
            status = json.load(f)
    except FileNotFoundError:  # aún no hubo ninguna pasada: la primera lo escribe completo
        status = None
    if status is not None:
        status.setdefault('batches', {})[name] = batch_status(batch, obs, action, reason, True)
        atomic_write(sp('status.json'), status)
    return {'opened': True, 'project': name, 'reason': reason, 'identifier': batch['identifier'],
            'issueId': batch['issueId'], 'heads': batch_heads(batch), 'items': obs['nItems'], 'ci': proof}


# ---------------------------------------------------------------- CLI
def cmd_pass(args):
    cfg = load_config()
    with locked():
        st = run_pass(cfg)
    print(json.dumps({k: st[k] for k in ('lastTickAt', 'enabled', 'unattended')}, ensure_ascii=False))


def cmd_status(args):
    """Lo que lee el agente: sin red, sin token, sin psql."""
    try:
        with open(sp('status.json')) as f:
            status = json.load(f)
    except FileNotFoundError:
        status = {}
    state = load_state()
    batch = state['batches'].get(args.project)
    out = {'project': args.project, 'status': (status.get('batches') or {}).get(args.project)}
    if batch:
        reviewed = set(batch.get('reviewedKeys') or [])
        out['batch'] = {
            'identifier': batch.get('identifier'), 'issueId': batch.get('issueId'), 'phase': batch.get('phase'),
            'heads': batch_heads(batch), 'reviewedHeads': batch.get('reviewedHeads'),
            'repos': batch.get('repos'),
            'newItems': [item_label(it) for v in batch.get('repos', {}).values() for it in v['items']
                         if item_key(it) not in reviewed] if reviewed else None,
        }
    print(json.dumps(out, ensure_ascii=False, indent=1))


def cmd_probe(args):
    cfg = load_config()
    pcfg = cfg['projects'][args.project]
    state = load_state()
    now = time.time()
    try:
        project_obs, obs = observe_project(cfg, args.project, pcfg, state, state['batches'].get(args.project), now)
    except ObsError as e:
        print(json.dumps({'error': e.kind, 'detail': str(e)}, ensure_ascii=False))
        return 1
    action, reason = decide_batch(state['batches'].get(args.project), obs, now, cfg)
    print(json.dumps({
        'repos': {r: {'prod': o['prodSha'], 'prodNote': o.get('prodNote'), 'head': o['head'], 'ci': o['ci'],
                      'red': o['red'], 'items': [f"{it['sha'][:7]} {item_label(it)}" for it in o['items']]}
                  for r, o in project_obs.items()},
        'nItems': obs['nItems'], 'ciStuck': obs['ciStuck'], 'deployed': obs['deployed'],
        'decision': {'action': action, 'reason': reason}}, ensure_ascii=False, indent=1))
    return 0


def cmd_open(args):
    cfg = load_config()
    if args.project not in cfg['projects']:
        raise SystemExit(f'proyecto desconocido: {args.project!r}')
    try:
        expected = expected_heads(cfg['projects'][args.project], args.expect_head)
    except ValueError as e:
        raise SystemExit(str(e))
    if cfg['enabled']:
        with locked():
            res = run_open(cfg, args.project, expected)
    else:
        res = {'opened': False, 'project': args.project, 'reason': 'disabled'}
    print(json.dumps(res, ensure_ascii=False))
    return 0 if res['opened'] else 1


def build_parser():
    p = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    sub = p.add_subparsers(dest='cmd', required=True)
    sub.add_parser('pass').set_defaults(fn=cmd_pass)
    for name, fn in (('status', cmd_status), ('probe', cmd_probe)):
        s = sub.add_parser(name)
        s.add_argument('--project', required=True)
        s.set_defaults(fn=fn)
    s = sub.add_parser('open', allow_abbrev=False)
    s.add_argument('--project', required=True)
    s.add_argument('--expect-head', action='append', required=True, metavar='REPO=SHA')
    s.set_defaults(fn=cmd_open)
    return p


def main(argv=None):
    args = build_parser().parse_args(argv)
    return args.fn(args) or 0


if __name__ == '__main__':
    sys.exit(main())
