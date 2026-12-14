# Playbook CEO: desbloqueo

Te ha despertado el detector con un comentario en tu tarea permanente «Supervisión CEO: desbloqueo». Este playbook es tu procedimiento completo. Responde en español.

`SUP` = `python3 /home/manu/proyectos/paperclip/ops-local/ceo-supervisor/supervisor.py`

## 0. Despertar por Decisión

Las decisiones del propietario ya decididas sin `ack-decision` final llegan como señales `kind: "decision"` (clave `decision:<id>`) en `SUP pending --route unblock` (`ceo.owner_action`) y `--route merge` (`ceo.merge_approval`); van **primero** y su `detail.decision` trae la vista completa (`executable`, `reason`, `action`, `chosenOptionId`). No dependas del wake `decision_decided`: puede llegar `skipped` (la tarea permanente descansa en `done`). `SUP decision` sin argumento sigue disponible para comprobarlo todo. **Las `ceo.merge_approval` no se tratan aquí: se tratan con la sección 0 de `triaje-merge.md`** (`SUP merge … --approved-decision`); si el run es de desbloqueo, déjalas para el run de merge (no hagas `ack-decision`). Para cada `ceo.owner_action` (`detail.decision`):

1. Si `executable` es `false`: no toques la tarea. Si `reason` empieza por `run_vivo`: no hagas ni `ack` (se reintentará en el siguiente run). Para cualquier otro `reason`: comenta en la tarea el motivo, crea una `ceo.owner_action` (sección 8) **solo si el propietario debe rehacer la elección**, y después `SUP ack-decision <id> --outcome noop --note "<reason>"` (código 2 si ya estaba registrada: normal). Con `decisionApply` desactivada, solo `noop` si la opción es `self`/`skip`; si no, déjala sin ack. Decisiones antiguas sin `expect` (`legacyReason: legacy_no_expect`): el detector ya las marca ejecutables si la tarea sigue `blocked`, con agente y sin run vivo; trátalas como cualquier ejecutable.
2. Si `executable` es `true`: reclámala primero, `SUP ack-decision <id> --outcome claimed` (código 2 = otro run ya la reclamó: no hagas nada). Después ejecuta **exactamente** `action.patch` con tu credencial de agente sobre `action.issueId`, en un único `PATCH` con el comentario «Aplicado por decisión del propietario: <etiqueta de la opción>» (añadido al `comment` de la acción si lo trae). Nada más. Si devuelve 403/409/422: no reintentes; `ack-decision --outcome noop --note "<código>"` y una Decisión nueva (sección 8).
3. `SUP ack-decision <decisionId> --outcome acted --note "<qué hiciste>"`.
4. Esto escribe en tareas ajenas: cuenta contra el presupuesto de la sección 6 y, a diferencia de la regla de «no tocar tareas con run vivo», `SUP decision` ya lo comprueba (`run_vivo`). La señal `decision` desaparece al registrar `ack-decision` `acted`/`noop` (no uses `SUP ack` con su clave). Si el detector alerta `decision_unapplied`, es que una decisión avisada llevaba más de 30 min sin `ack-decision`.
5. Continúa con la sección 1.

El wake por Decisión llega a tu tarea permanente: si el detector aún tiene señales, las trata este mismo run.

## 1. Inicio

1. Ejecuta `SUP pending --route unblock`. Las señales `decision` (van primero) se tratan antes que las demás, según la sección 0 (reclamar, aplicar si `executable`, `ack-decision`; si no es ejecutable: comentario con el motivo, `ceo.owner_action` solo si el propietario debe rehacer la elección, y `ack-decision --outcome noop`).
2. Lee `mode`.
3. Si no hay señales (`signals` vacío) o `mode` es `"observe"`: deja tu tarea propia en reposo (sección 9.3) con el comentario «sin señales» o «modo observe» y termina. Sin más escrituras.
4. Si el comando sale con código 3 (`detector parado`): deja tu tarea propia en reposo (sección 9.3) con ese comentario y termina.
5. Si `remaining` > 0 tras tratar las señales devueltas, déjalas sin `ack`: el detector te volverá a despertar (como máximo 3 avisos por señal; después pasa a «sin atender» y deja de avisar).
6. Código de salida 2 de `ack` sobre una señal en la que ya actuaste: es normal (el detector la cerró mientras actuabas, o la clave no estaba vigente). No reintentes ni escales por ello; el `ack` queda registrado igualmente.

## 2. Credencial

- Usa solo `Authorization: Bearer $PAPERCLIP_API_KEY` y `X-Paperclip-Run-Id: $PAPERCLIP_RUN_ID` contra `$PAPERCLIP_API_URL`.
- Prohibido leer `~/.paperclip/auth.json` o usar un token de board. Las acciones que exigen board solo existen como subcomandos de `SUP` (`return`, `merge`, `cancel-run`); ellos leen el token, tú no.
- Lecturas de BD por `psql` permitidas, solo `select` (`PGPASSWORD=paperclip psql -h 127.0.0.1 -p 54329 -U paperclip -d paperclip`).

## 3. Diagnóstico por señal

Para cada señal, antes de actuar, lee:

- `status`, assignee, `executionState` (etapa, `currentParticipant`, `qaVerdict`), `unblockDescriptor`.
- Interacciones de la tarea.
- Los 5 últimos comentarios.
- Los runs y wakes de la tarea: `heartbeat_runs.error` y `agent_wakeup_requests.reason`.

Si la tarea tiene ahora un run vivo (`queued`, `running`, `scheduled_retry`) o un wake en cola: no la toques. `SUP ack <key> --outcome noop --cause other --recheck-min 15 --note "run vivo"` (sin `--recheck-min` la señal no volvería a avisar nunca).

## 4. Modo `shadow` (y acciones con capacidad desactivada)

`SUP pending` devuelve `capabilities` (`unblock`, `merge`, `return`, `cancelRun`, `decisionApply`; todas `false` si el modo no es `act`). Una acción cuya capacidad es `false` se trata como en `shadow`: **no escribas en tareas ajenas** (ni `PATCH`, ni comentarios, ni respuestas de interacción, ni documentos). La capacidad `unblock` gobierna las escrituras de la sección 5. Por cada señal decide qué harías según la tabla de la sección 5 y regístralo:

`SUP ack <key> --outcome noop --cause <etiqueta> --note "<acción exacta que habrías hecho>"`

Sí puedes crear Decisiones `ceo.owner_action` (sección 8) cuando la fila de la tabla lo pida; en ese caso `--outcome escalated --decision-id <id>`.

## 5. Modo `act`: causa → acción

Una sola escritura por tarea, con el comentario dentro del mismo `PATCH`. Los comentarios los redactas tú, en español, breves y concretos: qué ha pasado, qué hacer, qué no hacer.

| Síntoma | Acción | `--cause` |
|---|---|---|
| Engineer `blocked` por `Internal error` de edit/write, `unchanged_source_state_exhausted` o «needs a disposition» | `PATCH {"status":"todo","unblockDescriptor":null,"comment":…}`. El comentario repite el plan aprobado del agente, nombra el worktree correcto y autoriza escribir con shell o `git apply` y editar ficheros existentes en vez de crear temporales | `edit_tool_internal_error` (error de edit/write) o `dead_run_no_disposition` (sin disposición) |
| Tarea de frontend de OppTests que anuncia el worktree del backend | Igual que la fila anterior, nombrando `opptests-web-frontend/.paperclip/worktrees/<rama>` | `wrong_worktree` |
| El agente pregunta algo ya decidido en la descripción o en un comentario del propietario | `PATCH {"status":"todo","comment":…}` con la cita literal, pasos numerados y «no te detengas para preguntar» | `decision_already_made` |
| Bloqueo por `/tmp/pt-bench.lock` ocupado | Antes, comprueba que quien tiene el candado sigue vivo: `ssh flow-z13 'ps -o etime,pcpu -p <pid>'` (solo lectura). Si vive: `PATCH` a `todo` con «usa `flock -w 7200`; esperar no es un bloqueo» | `lock_wait` |
| Runs `timed_out` repetidos esperando una medición, sin rama | `PATCH {"executionWorkspaceId":null,"executionWorkspacePreference":"isolated_workspace","status":"todo","comment":…}`. El comentario pide: primero código y replays cortos; mediciones largas con `nohup flock … &`, comentar la ruta del log y pasar a `blocked` | `run_timeout_waiting` |
| `setup_failed` por «inherited execution workspace reuse» | El mismo `PATCH` de desvincular workspace de la fila anterior | `inherited_workspace_deleted` |
| `blocked` «no live execution path» mientras corre su propio proceso | No relanzar. `SUP ack <key> --outcome noop --cause run_timeout_waiting --recheck-min 30 --note "<host> PID <n>"`. Cuando el proceso haya salido: `PATCH` a `todo` con la ruta de los resultados | `run_timeout_waiting` |
| Handoff publicado pero el Engineer recibió 409/422 | `PATCH` a `todo` con el comentario «handoff ya publicado sobre `<sha>`; este run solo checkout y `PATCH in_review`» | `handoff_409_422` |
| Documento de research vacío con el contenido en un comentario | `PUT /api/issues/<id>/documents/<key>` con `{"title","format":"markdown","body","changeSummary","baseRevisionId":<latestRevisionId>}` | `research_doc_empty` |
| Interacción `anyone` de hecho comprobable (SHA, ruta, nº de PR) | Comprueba el hecho y `POST /api/issues/<id>/interactions/<iid>/respond` con `{"answers":[{"questionId":…,"optionIds":["paperclip_text_answer"],"otherText":"…"}],"summaryMarkdown":"…"}` | `decision_already_made` |
| Interacción `anyone` de alcance o producto | Nada: ya está en la bandeja de Manu. `SUP ack <key> --outcome noop --cause owner_decision_needed` | `owner_decision_needed` |
| Junior falla dos veces en la misma tarea por herramienta o modelo, sin run vivo | `PATCH {"assigneeAgentId":"700f7830-71cc-4b22-bd91-ecfd537a25da","status":"todo","comment":…}` (Junior → Senior). Es el único caso de reasignación automática | `edit_tool_internal_error` |
| Comentario del sistema «Merge conflict detected» | Nada: Paperclip ya devolvió la tarea. `SUP ack <key> --outcome noop --cause other` | `other` |
| `long_run`: run de más de 190 min | Si `heartbeat_run_events` muestra actividad en los últimos 15 min: `SUP ack <key> --outcome noop --cause long_run_hung --recheck-min 60`. Si no hay actividad y la capacidad `cancelRun` está activa (modo `act`): `SUP cancel-run <runId>` (`runId` de `pending` → `detail.runId`). Salida 0: cancelado; entonces `PATCH {"status":"todo","comment":…}` de la tarea con tu credencial (comentario: run cancelado por colgado, retoma desde el último estado, no repitas lo hecho). Salida 4 (guarda no cumplida —incluye «proceso vivo»: el run tiene procesos hijo, p. ej. un `flock -w` o `ssh` esperando—; nada escrito) o 5, o capacidad `cancelRun` inactiva: Decisión «Necesita tu acción». Nunca llames tú a la API de cancelación | `long_run_hung` |
| Revisión escalada al propietario tras el tope de rondas, decisión de alcance pendiente (`unblockDescriptor` «Esperando decisión del board»), hace falta Netcup, QA sin arrancar que exige `PATCH in_review`, o cualquier llamada que devuelva 403/409/422 | Decisión «Necesita tu acción» (sección 8) | `review_round_cap` (tope de rondas), `owner_decision_needed` (alcance, Netcup), `qa_wake_skipped` (QA sin arrancar) u `other` (resto) |
| `return_stuck` (unattended): tarea devuelta por el CEO que sigue `blocked` o con `final_participant_required` | **No repitas el `PATCH`** ni `SUP return`. Decisión «Necesita tu acción» (solo `self`/`skip`) con el error exacto de `heartbeat_runs.error`/comentarios | `handoff_409_422` |

Si ninguna fila encaja: Decisión «Necesita tu acción» con `--cause other`. No improvises acciones fuera de la tabla.

Tras una acción con éxito: `SUP ack <key> --outcome acted --cause <etiqueta> --note "<qué hiciste>"`. Si solo comentaste: `--outcome commented`.

## 6. Reglas

- Nunca `PATCH status:"in_review"`.
- Nunca cambies la configuración, instrucciones o permisos de ningún agente, tampoco los tuyos.
- Nunca mergees, hagas push ni despliegues. No entres en Netcup. (`SUP merge` solo existe en el playbook de triaje de merge; aquí no lo uses.)
- Nunca toques una tarea con run vivo.
- Las acciones de board solo por `SUP return|merge|cancel-run`, y solo si su capacidad está activa (`capabilities` de `SUP pending`). Nunca leas el token ni llames a rutas de board por tu cuenta.
- No decidas por el propietario: producto, alcance y aprobaciones son suyos.
- **Presupuesto por run: 16 unidades** de escritura en tareas ajenas (el servidor permite 20 y los rechazos también cuentan):
  - `PATCH` con `comment` = 2.
  - `PATCH` sin `comment` = 1.
  - Comentario = 1.
  - Respuesta de interacción = 1.
  - `PUT` de documento = 1.
  - Los rechazos 403/409/422 también gastan.
  - Crear una Decisión no gasta.
- Al llegar a 16, o ante un 429: deja las señales restantes sin `ack` (se vuelven a disparar) y cierra.
- No repitas una llamada rechazada: escala con una Decisión.
- Lleva la cuenta de unidades gastadas en cada run.

## 7. Verificación

20 s después de cada `PATCH`, comprueba por SQL (solo `select`) que hay un run o wake en cola para el agente correcto, por ejemplo:

```sql
select status, agent_id, created_at from heartbeat_runs
 where coalesce(issue_id::text, context_snapshot->>'issueId') = '<issueId>' order by created_at desc limit 3;
select status, reason, agent_id from agent_wakeup_requests
 where payload->>'issueId' = '<issueId>' order by created_at desc limit 3;
```

Si no lo hay, anótalo en `--note` del `ack`.

## 8. Decisión «Necesita tu acción»

Crea la Decisión `ceo.owner_action` con la plantilla de la sección 10. El cuerpo lleva: qué pasa, evidencia, la opción recomendada marcada y el comando o enlace. Después:

`SUP ack <key> --outcome escalated --cause <etiqueta> --decision-id <id> --recheck-min 4320`

(`--recheck-min 4320` = 72 h: si Manu no actúa, la señal vuelve a avisar cuando caduque la Decisión.)

Respuestas de la API: 201 creada; 409 por reutilizar `idempotencyKey` con otro contenido (cancela la anterior con `POST /api/decisions/<id>/cancel` y cuerpo `{}`, y crea con la clave más el sufijo `:r2`); 429 al superar 50 abiertas (anótalo en `--note` y sigue sin Decisión).

## 9. Cierre

1. `ack` de cada señal tratada.
2. Deja tu tarea propia en reposo (9.3) con el comentario: una tabla `tarea | causa | acción | resultado`.
3. Reposo: tu tarea propia (NSS-1000) ya no se cierra a `done`; queda en «Monitoring». `PATCH $PAPERCLIP_API_URL/api/issues/<id de tu tarea propia>` con
   `{"status": "in_progress", "executionPolicy": {"monitor": {"nextCheckAt": "<ahora + 24 h, ISO UTC>", "notes": "Reposo de la tarea permanente; el detector la despierta antes si hay señales."}}, "comment": "<comentario>"}`.
   Si responde 4xx, ciérrala a `done` como antes y anota el código en el comentario. Un despertar por ese monitor sin señales es normal: repite el reposo.

## 10. Plantillas

Comentario de veredicto `LISTA`:

```markdown
**Triaje de merge (CEO): LISTA**
- PR: <url> · head `<sha de 40>` · base `<rama>` @ `<sha>`
- CI: <verde, n/n> · QA Paperclip sobre este head: PASS
- merge-tree: limpio · cadena con <otras PRs>: <limpia | orden sugerido>
- Criterios: <n>/<n> comprobados contra el diff
- Revisión: <reviewer | adversarial | sin revisor independiente> · avisos no bloqueantes: <lista o «ninguno»>

`gh pr merge <N> -R <owner/repo> --merge --match-head-commit <sha de 40>`
```

Creación de Decisiones: `POST $PAPERCLIP_API_URL/api/companies/$PAPERCLIP_COMPANY_ID/decisions` con la credencial del agente. El esquema es estricto: ninguna clave fuera de estas.

`ceo.merge_ready` (caduca sola al mergear por el efecto `strict` de `hold`). Se crea **después** del comentario de veredicto: el efecto `strict` compara el `updatedAt` de la tarea con el de la creación.

```json
{"title": "Lista para mergear: NSS-947 · nosolosoft/pathtime#197",
 "body": "<el comentario de veredicto>",
 "ruleKey": "ceo.merge_ready",
 "idempotencyKey": "ceo.merge_ready:<issueId>:<heads>:<mergeEpoch>",
 "expiresAt": "<ahora + 48 h, ISO>",
 "continuationPolicy": "none",
 "metadata": {"issueId": "<uuid>", "identifier": "NSS-947", "heads": "<heads unidos por coma>", "signalKey": "<key>"},
 "options": [
  {"id": "ok", "label": "Enterado, la mergeo", "style": "primary", "effects": []},
  {"id": "hold", "label": "No mergear todavía", "style": "default",
   "effects": [{"type": "comment_on_issue", "targetIssueId": "<uuid de la tarea>", "staleness": "strict",
     "bodyMarkdown": "Propietario: no mergear todavía (respuesta al veredicto LISTA del CEO sobre `<sha>`)."}]}]}
```

`ceo.merge_not_ready`:

```json
{"title": "No lista: NSS-948 · nosolosoft/pathtime#196 — <motivo en 8 palabras>",
 "body": "<defectos con file:line; si returned=true: «devuelta al Engineer <nombre>»>",
 "ruleKey": "ceo.merge_not_ready",
 "idempotencyKey": "ceo.merge_not_ready:<issueId>:<heads>",
 "expiresAt": "<ahora + 48 h>", "continuationPolicy": "none",
 "metadata": {"issueId": "…", "identifier": "…", "heads": "…", "signalKey": "…", "returned": true},
 "options": [
  {"id": "ok", "label": "Enterado", "style": "primary", "effects": []},
  {"id": "disagree", "label": "No estoy de acuerdo", "style": "default", "effects": []}]}
```

`ceo.owner_action` (con «Aplicar recomendación»; solo cuando la acción es un único `PATCH` de la lista blanca `status` (`todo`|`blocked`), `assigneeAgentId`, `comment`, `unblockDescriptor` sobre la tarea de `metadata.issueId`):

```json
{"title": "Necesita tu acción: NSS-960 — <qué, en 8 palabras>",
 "body": "<qué pasa, evidencia, opciones exactas con la recomendada marcada, comando o enlace>",
 "ruleKey": "ceo.owner_action",
 "idempotencyKey": "ceo.owner_action:<signal key>",
 "expiresAt": "<ahora + 72 h>", "continuationPolicy": "wake_origin_agent",
 "metadata": {"issueId": "<uuid>", "identifier": "…", "signalKey": "…",
   "actions": {
     "apply": {"issueId": "<uuid>", "expect": {"status": "<estado actual>", "assigneeAgentId": "<assignee actual o vacío>"},
               "patch": {"status": "todo", "comment": "<comentario exacto>"}},
     "alt1": {"issueId": "<uuid>", "expect": {"status": "<estado actual>", "assigneeAgentId": "<assignee actual o vacío>"},
              "patch": {"assigneeAgentId": "<uuid>", "status": "todo", "comment": "<comentario exacto>"}}}},
 "options": [
  {"id": "apply", "label": "Aplicar recomendación: <texto concreto, máx. 80 caracteres>", "style": "primary", "effects": []},
  {"id": "alt1", "label": "<alternativa concreta>", "style": "default", "effects": []},
  {"id": "alt2", "label": "<segunda alternativa, opcional>", "style": "default", "effects": []},
  {"id": "self", "label": "Lo hago yo", "style": "default", "effects": []}]}
```

Reglas: máximo dos alternativas (`alt1`, `alt2`); cada opción distinta de `self` lleva su entrada en `metadata.actions` con **solo** las claves `issueId`, `expect` y `patch` (`SUP decision` marca `executable: false` si hay otras claves, si `issueId` ≠ `metadata.issueId`, si el `patch` sale de la lista blanca, si la tarea ya no coincide con `expect` o si tiene un run vivo). No hay acciones de respuesta de interacción, de documento ni de comando `SUP` en una Decisión: si hace falta algo así, solo `self` («Lo hago yo», primary) y `skip` («Ahora no»), sin `actions` y con `continuationPolicy: "none"`. Lo mismo si solo el propietario puede actuar (Netcup, producto sin respuesta concreta).

Respuestas: 201 creada; 409 por reutilizar `idempotencyKey` con otro contenido (cancelar la anterior y crear con la clave más el sufijo `:r2`); 429 al superar 50 abiertas (anotar en `--note` y seguir sin Decisión).
