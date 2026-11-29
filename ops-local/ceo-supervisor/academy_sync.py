#!/usr/bin/env python3
"""Sincronización automática `develop → academy` (OppTests Academy).

Cada pasada (timer de 30 min) comprueba, por repo, si `academy` contiene `develop`. Si no, abre un PR desde
`sync/develop-into-academy` con el merge ya hecho (`git merge-tree`) y, cuando su CI queda en verde, integra
por fast-forward (push sin --force del head del PR a `academy`). Nunca resuelve conflictos: un conflicto, una
CI roja o el vencimiento del plazo crean una tarea Paperclip asignada al propietario, sin agente.
Los repos avanzan juntos: si uno está bloqueado, el otro no integra.
"""
import argparse
import fcntl
import json
import os
import sys
import time
from contextlib import contextmanager
from datetime import date, datetime, timezone

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from supervisor import api, atomic_write, checks_problem, run_gh  # noqa: E402
from iqa import ObsError, is_ancestor, run, sync_mirror  # noqa: E402

GIT_SEC = 120
DEFAULTS = dict(enabled=False, apiBase='http://127.0.0.1:3100', source='develop', target='academy',
                syncBranch='sync/develop-into-academy', minIntervalHours=24, noChecksGraceMin=20,
                expiry=None, repos=[])
BLOCKING = ('blocked_forbidden', 'report_conflict', 'report_red')
MOVING = ('open_pr', 'rebuild', 'fast_forward')
REPORTS = ('report_conflict', 'report_red')


# ---------------------------------------------------------------- rutas, config, estado
def config_path():
    return os.environ.get('ACADEMY_SYNC_CONFIG') or os.path.expanduser('~/.config/paperclip-academy-sync/config.json')


def state_dir():
    return os.environ.get('ACADEMY_SYNC_STATE_DIR') or os.path.expanduser('~/.local/state/paperclip-academy-sync')


def sp(name):
    return os.path.join(state_dir(), name)


def load_config():
    with open(config_path()) as f:
        cfg = dict(DEFAULTS, **json.load(f))
    for k in ('companyId', 'ownerUserId', 'projectId', 'committerEmail'):
        if not cfg.get(k):
            raise ValueError(f'config.{k} vacío')
    if not cfg['repos']:
        raise ValueError('config.repos vacío')
    return cfg


def load_state():
    try:
        with open(sp('state.json')) as f:
            st = json.load(f)
    except FileNotFoundError:
        st = {}
    st.setdefault('repos', {})
    st.setdefault('expiredIssueId', None)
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


def iso(ts):
    return datetime.fromtimestamp(ts, timezone.utc).isoformat()


def parse_ts(text):
    return datetime.fromisoformat(text.replace('Z', '+00:00')).timestamp()


# ---------------------------------------------------------------- observación (E/S)
def gitout(mirror, *args):
    rc, out, err = run(['git', '-C', mirror, *args], GIT_SEC)
    if rc != 0:
        raise ObsError('git', f'git {args[0]}: {err[:200]}')
    return out


def merge_tree(mirror, target, source):
    """{'tree', 'conflicts'}: árbol del merge y ficheros en conflicto (lista vacía si limpio)."""
    rc, out, err = run(['git', '-C', mirror, 'merge-tree', '--write-tree', '--name-only', target, source], GIT_SEC)
    if rc not in (0, 1):
        raise ObsError('git', f'merge-tree: {err[:200]}')
    lines = out.split('\n')
    conflicts = []
    if rc == 1:
        for line in lines[1:]:
            if not line:
                break
            conflicts.append(line)
    return {'tree': lines[0].strip(), 'conflicts': conflicts}


def find_pr(cfg, repo):
    rc, so, se = run_gh(['pr', 'list', '-R', repo, '--head', cfg['syncBranch'], '--base', cfg['target'],
                         '--state', 'open', '--json', 'number,headRefOid,createdAt,statusCheckRollup,url',
                         '--limit', '1'])
    if rc != 0:
        raise ObsError('gh', f'{repo}: gh pr list: {se.strip()[:200]}')
    prs = json.loads(so or '[]')
    return prs[0] if prs else None


def observe(cfg, r):
    repo, m = r['repo'], r['mirror']
    sync_mirror(repo, m)
    target = gitout(m, 'rev-parse', f"refs/heads/{cfg['target']}").strip()
    source = gitout(m, 'rev-parse', f"refs/heads/{cfg['source']}").strip()
    o = {'repo': repo, 'target': target, 'source': source, 'contained': is_ancestor(m, source, target),
         'forbidden': [], 'pr': None, 'merge': None}
    if o['contained']:
        return o
    paths = r.get('forbiddenAddedPaths') or []
    if paths:
        out = gitout(m, 'diff', '--name-only', '--diff-filter=A', f'{source}...{target}', '--', *paths)
        o['forbidden'] = [x for x in out.split('\n') if x]
    pr = find_pr(cfg, repo)
    if pr:
        parents = gitout(m, 'rev-list', '--parents', '-n1', pr['headRefOid']).split()
        pr['firstParent'] = parents[1] if len(parents) > 1 else None
        o['pr'] = pr
    if not pr or pr['firstParent'] != target:
        o['merge'] = merge_tree(m, target, source)
    return o


def issue_open(cfg, issue_id):
    if not issue_id:
        return False
    code, data = api(cfg, 'GET', f'/api/issues/{issue_id}')
    if code == 404:
        return False
    if not 200 <= code < 300:
        raise ObsError('api', f'GET issue {issue_id}: {code}')
    return data.get('status') not in ('done', 'cancelled')


def expiry_issue_done(cfg, now):
    """None si el plazo no ha vencido; si ha vencido, si la tarea de excepción está `done`."""
    exp = cfg.get('expiry') or {}
    if not exp.get('date') or datetime.fromtimestamp(now, timezone.utc).date() <= date.fromisoformat(exp['date']):
        return None
    ident = exp.get('unlessIssueDone')
    if not ident:
        return False
    code, data = api(cfg, 'GET', f'/api/issues/{ident}')
    if not 200 <= code < 300:
        raise ObsError('api', f'GET issue {ident}: {code}')
    return data.get('status') == 'done'


def short(paths, n=5):
    return ', '.join(paths[:n]) + (f' (+{len(paths) - n} más)' if len(paths) > n else '')


# ---------------------------------------------------------------- decisión (pura)
def decide(o, st, cfg, now, expiry_done=None):
    """Primera regla que aplica. `expiry_done`: None = plazo no vencido; bool = vencido y estado de la excepción."""
    def d(action, reason):
        return {'action': action, 'reason': reason}

    if not cfg['enabled']:
        return d('none', 'disabled')
    if expiry_done is False:
        return d('expired', f"plazo {cfg['expiry']['date']} vencido sin {cfg['expiry'].get('unlessIssueDone')} hecha")
    if o['contained']:
        return d('none', 'up_to_date')
    if o['forbidden']:
        return d('blocked_forbidden', 'academy añade rutas prohibidas: ' + short(o['forbidden']))
    pr = o['pr']
    if pr and pr['firstParent'] != o['target']:
        if o['merge']['conflicts']:
            return d('report_conflict', 'conflicto en: ' + short(o['merge']['conflicts']))
        return d('rebuild', f"{cfg['target']} avanzó desde que se abrió el PR #{pr['number']}")
    if pr:
        rollup = pr.get('statusCheckRollup') or []
        problem = checks_problem(rollup)
        if problem and problem.startswith('check pendiente'):
            return d('wait_ci', problem)
        if not rollup:
            age_min = (now - parse_ts(pr['createdAt'])) / 60
            if age_min < cfg['noChecksGraceMin']:
                return d('wait_ci', f'PR #{pr["number"]} sin checks todavía ({age_min:.0f} min)')
            return d('fast_forward', f'PR #{pr["number"]} sin checks tras {cfg["noChecksGraceMin"]} min')
        if problem:
            return d('report_red', problem)
        return d('fast_forward', f'PR #{pr["number"]} en verde')
    last = (st.get('repos', {}).get(o['repo']) or {}).get('lastOpenedAt')
    if last and now - last < cfg['minIntervalHours'] * 3600:
        return d('wait_interval', f'último PR hace {(now - last) / 3600:.1f} h')
    if o['merge']['conflicts']:
        return d('report_conflict', 'conflicto en: ' + short(o['merge']['conflicts']))
    return d('open_pr', 'develop tiene commits que academy no contiene')


def reconcile(decisions):
    """Los repos avanzan juntos: un bloqueo frena a los demás; el fast-forward solo si nadie queda a medias."""
    out = {k: dict(v) for k, v in decisions.items()}
    blocked = [k for k, v in decisions.items() if v['action'] in BLOCKING]
    if blocked:
        for k, v in out.items():
            if v['action'] in MOVING:
                out[k] = {'action': 'hold_peer', 'reason': 'bloqueado por ' + ', '.join(blocked)}
        return out
    if any(v['action'] == 'fast_forward' for v in decisions.values()) and \
            not all(v['action'] in ('fast_forward', 'none') for v in decisions.values()):
        waiting = [k for k, v in decisions.items() if v['action'] not in ('fast_forward', 'none')]
        for k, v in out.items():
            if v['action'] == 'fast_forward':
                out[k] = {'action': 'hold_peer', 'reason': 'esperando a ' + ', '.join(waiting)}
    return out


# ---------------------------------------------------------------- ejecución (E/S)
def push(mirror, repo, refspec):
    rc, _, err = run(['git', '-C', mirror, 'push', '-q', f'git@github.com:{repo}.git', refspec], GIT_SEC)
    return rc == 0, err


def mirror_of(cfg, repo):
    return next(r['mirror'] for r in cfg['repos'] if r['repo'] == repo)


def do_open(cfg, o, rst, now):
    repo, m = o['repo'], mirror_of(cfg, o['repo'])
    sha = gitout(m, '-c', 'user.name=academy-sync', '-c', f"user.email={cfg['committerEmail']}",
                 'commit-tree', o['merge']['tree'], '-p', o['target'], '-p', o['source'],
                 '-m', f"Merge {cfg['source']} into {cfg['target']} (sync {o['source'][:8]})").strip()
    ok, err = push(m, repo, f"+{sha}:refs/heads/{cfg['syncBranch']}")
    if not ok:
        raise ObsError('git', f'{repo}: push {cfg["syncBranch"]}: {err[:200]}')
    if not o['pr']:
        rc, so, se = run_gh(['pr', 'create', '-R', repo, '--base', cfg['target'], '--head', cfg['syncBranch'],
                             '--title', f"Sync {cfg['source']} → {cfg['target']} ({o['source'][:8]})",
                             '--body', 'Sincronización automática. Se integra por fast-forward cuando la CI '
                                       'queda en verde.'])
        if rc != 0:
            raise ObsError('gh', f'{repo}: gh pr create: {se.strip()[:200]}')
        log(f'{repo}: PR {so.strip()}')
    rst['lastOpenedAt'] = now
    return sha


def do_fast_forward(cfg, o):
    repo, m = o['repo'], mirror_of(cfg, o['repo'])
    ok, err = push(m, repo, f"{o['pr']['headRefOid']}:refs/heads/{cfg['target']}")
    if not ok:
        log(f'{repo}: fast-forward rechazado (la próxima pasada reconstruye): {err[:200]}')
        return False
    push(m, repo, f":refs/heads/{cfg['syncBranch']}")
    return True


RESOLVE_HOWTO = (
    '## Cómo se resuelve\n'
    'Una tarea normal del proyecto «OppTests Academy»: rama desde `origin/academy`, `git merge origin/develop`, '
    'resolver, PR contra `academy`, QA (`opptests-qa-preview up NSS-n --base academy --academy …`) y aprobación '
    'del propietario. Al mergearse, la siguiente pasada de `academy_sync.py` ve `academy` al día.\n')


def report(cfg, st_key_holder, key, title, body):
    """Crea la tarea del propietario si no hay una abierta en `st_key_holder[key]`. Devuelve el id."""
    if issue_open(cfg, st_key_holder.get(key)):
        return st_key_holder[key]
    code, data = api(cfg, 'POST', f"/api/companies/{cfg['companyId']}/issues", {
        'projectId': cfg['projectId'], 'assigneeUserId': cfg['ownerUserId'], 'status': 'in_progress',
        'priority': 'high', 'title': title, 'description': body})
    if not 200 <= code < 300:
        raise ObsError('api', f'POST issue: {code} {str(data)[:200]}')
    st_key_holder[key] = data['id']
    log(f"tarea {data.get('identifier')}: {title}")
    return data['id']


def report_body(cfg, o, dec):
    pr = o['pr']
    lines = [f"Repo `{o['repo']}`: `{cfg['target']}` = `{o['target']}`, `{cfg['source']}` = `{o['source']}`.", '',
             f"Motivo: {dec['reason']}."]
    if pr:
        lines.append(f"PR de sincronización: {pr.get('url') or '#' + str(pr['number'])} (head `{pr['headRefOid']}`).")
    conflicts = (o.get('merge') or {}).get('conflicts') or []
    if dec['action'] == 'report_conflict' and conflicts:
        lines += ['', 'Ficheros en conflicto:'] + [f'- `{c}`' for c in conflicts]
    return '\n'.join(lines) + '\n\n' + RESOLVE_HOWTO


def execute(cfg, st, o, dec, now):
    repo = o['repo']
    rst = st['repos'].setdefault(repo, {})
    a = dec['action']
    if a in ('open_pr', 'rebuild'):
        do_open(cfg, o, rst, now)
    elif a == 'fast_forward':
        if do_fast_forward(cfg, o):
            rst.pop('reportedHead', None)
    elif a == 'report_conflict':
        report(cfg, rst, 'issueId', f"Academy: conflicto al sincronizar {cfg['source']} → {cfg['target']} ({repo})",
               report_body(cfg, o, dec))
    elif a == 'report_red':
        head = o['pr']['headRefOid']
        if rst.get('reportedHead') != head:  # una tarea por head rojo, y nunca dos abiertas a la vez
            report(cfg, rst, 'issueId', f"Academy: CI en rojo tras sincronizar {cfg['source']} → {cfg['target']} "
                                        f"({repo})", report_body(cfg, o, dec))
            rst['reportedHead'] = head


def report_expired(cfg, st):
    exp = cfg['expiry']
    body = (f"El plazo de Academy ({exp['date']}) ha vencido y {exp.get('unlessIssueDone')} no está hecha. "
            'La sincronización `develop → academy` queda parada.\n\nElige una:\n'
            '- Ampliar: cambia `expiry.date` en `~/.config/paperclip-academy-sync/config.json`.\n'
            '- Archivar: tag `academy-archived-<fecha>` en los dos repos y '
            '`systemctl --user disable --now paperclip-academy-sync.timer`.\n')
    report(cfg, st, 'expiredIssueId', f"Academy: plazo vencido sin prueba de interés ({exp.get('unlessIssueDone')})",
           body)


def cmd_pass(_args):
    cfg = load_config()
    now = time.time()
    with locked():
        st = load_state()
        status = {}
        try:
            expiry_done = expiry_issue_done(cfg, now) if cfg['enabled'] else None
            observed = {r['repo']: observe(cfg, r) for r in cfg['repos']}
        except ObsError as e:
            log(f'observación fallida ({e.kind}): {e}')
            atomic_write(sp('status.json'), {'at': iso(now), 'error': str(e)})
            return 1
        decisions = reconcile({k: decide(o, st, cfg, now, expiry_done) for k, o in observed.items()})
        rc = 0
        if any(d['action'] == 'expired' for d in decisions.values()):
            try:
                report_expired(cfg, st)
            except ObsError as e:
                log(f'caducidad: {e}')
                rc = 1
        for repo, o in observed.items():
            dec = decisions[repo]
            try:
                if dec['action'] != 'expired':
                    execute(cfg, st, o, dec, now)
            except ObsError as e:
                log(f'{repo}: {dec["action"]} falló: {e}')
                dec = {'action': 'error', 'reason': str(e)}
                rc = 1
            log(f"{repo}: {dec['action']} — {dec['reason']}")
            status[repo] = {**dec, 'pr': (o['pr'] or {}).get('number'), 'source': o['source'],
                            'target': o['target'], 'at': iso(now)}
        atomic_write(sp('state.json'), st)
        atomic_write(sp('status.json'), status)
        return rc


def cmd_status(_args):
    try:
        with open(sp('status.json')) as f:
            print(f.read())
    except FileNotFoundError:
        print('{}')
    return 0


def main():
    p = argparse.ArgumentParser(description=__doc__.split('\n')[0])
    sub = p.add_subparsers(dest='cmd', required=True)
    sub.add_parser('pass', help='una pasada').set_defaults(fn=cmd_pass)
    sub.add_parser('status', help='imprime status.json').set_defaults(fn=cmd_status)
    a = p.parse_args()
    return a.fn(a)


if __name__ == '__main__':
    sys.exit(main())
