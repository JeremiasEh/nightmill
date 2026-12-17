{{- define "nightmill.fullname" -}}
{{- if contains .Chart.Name .Release.Name -}}
{{- .Release.Name | trunc 40 | trimSuffix "-" -}}
{{- else -}}
{{- printf "%s-%s" .Release.Name .Chart.Name | trunc 40 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}

{{- define "nightmill.labels" -}}
app.kubernetes.io/name: nightmill
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version }}
{{- end -}}

{{/* Selector labels of one part: server, egress, postgres. */}}
{{- define "nightmill.selector" -}}
app.kubernetes.io/name: nightmill
app.kubernetes.io/instance: {{ .root.Release.Name }}
app.kubernetes.io/component: {{ .component }}
{{- end -}}

{{- define "nightmill.runsNamespace" -}}
{{- default (printf "%s-runs" .Release.Namespace) .Values.runs.namespace -}}
{{- end -}}

{{- define "nightmill.egressHost" -}}
{{- printf "%s-egress.%s.svc" (include "nightmill.fullname" .) .Release.Namespace -}}
{{- end -}}

{{/* An image from a registry, pinned by digest. */}}
{{- define "nightmill.image" -}}
{{- $image := index .root.Values.images .name -}}
{{- if not (regexMatch "^[^\\s@]+@sha256:[0-9a-f]{64}$" $image) -}}
{{- fail (printf "images.%s: give an image from a registry, pinned by digest (name@sha256:...)" .name) -}}
{{- end -}}
{{- $image -}}
{{- end -}}

{{/* A value of the internal Secret: kept once made, else 64 new hexadecimal digits. */}}
{{- define "nightmill.internal" -}}
{{- $secret := lookup "v1" "Secret" .root.Release.Namespace (printf "%s-internal" (include "nightmill.fullname" .root)) -}}
{{- if and $secret (index $secret.data .key) -}}
{{- index $secret.data .key -}}
{{- else -}}
{{- randAlphaNum 64 | sha256sum | b64enc -}}
{{- end -}}
{{- end -}}

{{- define "nightmill.podSecurity" -}}
runAsUser: 1000
runAsGroup: 1000
runAsNonRoot: true
fsGroup: 1000
seccompProfile: { type: RuntimeDefault }
{{- end -}}

{{- define "nightmill.containerSecurity" -}}
allowPrivilegeEscalation: false
readOnlyRootFilesystem: true
capabilities: { drop: [ALL] }
{{- end -}}

{{/* The database, for the backups next to the server. */}}
{{- define "nightmill.backupEnv" -}}
- { name: PGHOST, value: {{ ternary (printf "%s-postgres" (include "nightmill.fullname" .)) .Values.database.host .Values.database.builtin | quote }} }
- { name: PGPORT, value: {{ .Values.database.port | quote }} }
- { name: PGUSER, value: {{ .Values.database.user | quote }} }
- { name: PGDATABASE, value: {{ .Values.database.name | quote }} }
- { name: NIGHTMILL_BACKUP_AT, value: {{ .Values.backup.at | quote }} }
- { name: NIGHTMILL_BACKUP_KEEP, value: {{ .Values.backup.keep | quote }} }
{{- end -}}

{{- define "nightmill.backupMounts" -}}
- { name: config, mountPath: /etc/nightmill/backup.sh, subPath: backup.sh, readOnly: true }
- { name: backup-secrets, mountPath: /run/secrets, readOnly: true }
- { name: data, mountPath: /backups, subPath: backups }
- { name: tmp, mountPath: /tmp }
{{- end -}}
