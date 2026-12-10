<script setup>
    import { computed, ref, watch } from 'vue';
    import { api } from '../../lib/http.js';

    const props = defineProps({
        profile: { type: Object, required: true },
    });

    const loading = ref(true);
    const loaded = ref(false);
    const isOpen = ref(false);
    const saving = ref(false);
    const creatingAgent = ref(false);
    const error = ref('');
    const account = ref(null);
    const totalGiB = ref('100');
    const agentName = ref('');
    const sourceLabel = ref('');
    const generatedConfig = ref('');
    const generatedInstallCommand = ref('');
    const notice = ref('');

    const progress = computed(() => {
        if (!account.value || !account.value.totalBytes) return 0;
        return Math.min(100, Math.max(0, (account.value.usedBytes / account.value.totalBytes) * 100));
    });

    const formatBytes = (value) => {
        const bytes = Math.max(0, Number(value) || 0);
        if (bytes < 1024) return `${bytes.toFixed(0)} B`;
        const units = ['KB', 'MB', 'GB', 'TB', 'PB'];
        let amount = bytes / 1024;
        let index = 0;
        while (amount >= 1024 && index < units.length - 1) {
            amount /= 1024;
            index += 1;
        }
        return `${amount.toFixed(amount >= 100 ? 0 : amount >= 10 ? 1 : 2)} ${units[index]}`;
    };

    const formatDate = (value) => {
        if (!value) return '未上报';
        const date = new Date(value);
        return Number.isNaN(date.getTime()) ? '未知' : date.toLocaleString();
    };

    const sourceStatus = (source) => {
        if (!source.agentEnabled || !source.sourceEnabled) return '已停用';
        if (!source.lastSeenAt) return '等待首次上报';
        const age = Date.now() - new Date(source.lastSeenAt).getTime();
        return age <= 120000 ? '在线' : '数据陈旧';
    };

    async function refresh() {
        loading.value = true;
        error.value = '';
        try {
            const result = await api.get(
                `/api/traffic/accounts?profileId=${encodeURIComponent(props.profile.id)}`
            );
            account.value = result?.account || null;
            if (account.value) {
                totalGiB.value = String(Number(account.value.totalBytes || 0) / (1024 ** 3));
            }
        } catch (err) {
            error.value = err?.message || '读取流量账户失败';
        } finally {
            loading.value = false;
            loaded.value = true;
        }
    }

    function handleToggle(event) {
        isOpen.value = Boolean(event?.target?.open);
        if (isOpen.value && !loaded.value) refresh();
    }

    async function saveAccount() {
        const gigabytes = Number(totalGiB.value);
        if (!Number.isFinite(gigabytes) || gigabytes < 0 || gigabytes > 8000000) {
            error.value = '总额度必须是有效的非负 GB 数值，0 表示不限量。';
            return;
        }
        saving.value = true;
        error.value = '';
        try {
            const totalBytes = Math.round(gigabytes * (1024 ** 3));
            const result = account.value
                ? await api.put(`/api/traffic/accounts/${encodeURIComponent(account.value.id)}`, {
                      totalBytes,
                      enabled: true,
                  })
                : await api.post('/api/traffic/accounts', {
                      profileId: props.profile.id,
                      totalBytes,
                  });
            account.value = result?.account || account.value;
            notice.value = '流量账户已保存';
        } catch (err) {
            error.value = err?.message || '保存流量账户失败';
        } finally {
            saving.value = false;
        }
    }

    async function disableAgent(source) {
        if (!source?.agentId || !window.confirm(`确定停用 Agent「${source.agentName}」吗？该 Agent 的 Token 将立即失效。`)) {
            return;
        }
        error.value = '';
        notice.value = '';
        try {
            await api.del(`/api/traffic/agents/${encodeURIComponent(source.agentId)}`);
            notice.value = `Agent「${source.agentName}」已停用，历史流量记录保留。`;
            await refresh();
        } catch (err) {
            error.value = err?.message || '停用 Agent 失败';
        }
    }

    async function createAgent() {
        if (!account.value?.id) {
            error.value = '请先创建流量账户。';
            return;
        }
        const name = agentName.value.trim();
        const label = sourceLabel.value.trim();
        if (!name || !label) {
            error.value = '请填写 Agent 名称和来源名称。';
            return;
        }

        creatingAgent.value = true;
        error.value = '';
        notice.value = '';
        generatedConfig.value = '';
        try {
            const result = await api.post('/api/traffic/agents', {
                accountId: account.value.id,
                name,
                sourceLabel: label,
                adapterType: 'xray',
            });
            const reportUrl = new URL(
                result.reportPath || '/api/traffic/v1/report',
                window.location.origin
            ).toString();
            const agentConfig = {
                agent_id: result.agent.id,
                token: result.token,
                report_url: reportUrl,
                xray_binary: '/usr/local/bin/xray',
                xray_api: '127.0.0.1:10085',
                xray_service: 'xray.service',
                xray_config_path: '/usr/local/etc/xray/config.json',
                poll_interval_seconds: 15,
                state_path: '/var/lib/misub-agent/state.json',
                sources: [
                    {
                        source_id: result.source.id,
                        inbound_port: 443,
                        user_level: 1,
                    },
                ],
            };
            generatedConfig.value = JSON.stringify(agentConfig, null, 2);
            generatedInstallCommand.value = [
                'umask 077',
                "cat > /root/misub-agent-config.json <<'MISUB_AGENT_CONFIG'",
                generatedConfig.value,
                'MISUB_AGENT_CONFIG',
                'curl -fsSL https://raw.githubusercontent.com/anyi2/MiSub/anyi/traffic-integration/agent/install.sh -o /root/misub-agent-install.sh',
                'chmod 700 /root/misub-agent-install.sh',
                'bash /root/misub-agent-install.sh /root/misub-agent-config.json --initialize-state',
            ].join('\n');
            agentName.value = '';
            sourceLabel.value = '';
            notice.value = 'Agent 已创建。Token 只显示这一次，请复制保存；MiSub 不保存明文 Token。';
            await refresh();
        } catch (err) {
            error.value = err?.message || '创建 Agent 失败';
        } finally {
            creatingAgent.value = false;
        }
    }

    async function copyConfig() {
        if (!generatedConfig.value) return;
        try {
            await navigator.clipboard.writeText(generatedConfig.value);
            notice.value = 'Agent 配置已复制';
        } catch {
            error.value = '浏览器未授予剪贴板权限，请手动复制配置文本。';
        }
    }

    async function copyInstallCommand() {
        if (!generatedInstallCommand.value) return;
        try {
            await navigator.clipboard.writeText(generatedInstallCommand.value);
            notice.value = '一键安装命令已复制。SSH 登录 ShanDun-De 后整段粘贴执行即可。';
        } catch {
            error.value = '浏览器未授予剪贴板权限，请手动复制安装命令。';
        }
    }

    watch(
        () => props.profile.id,
        () => {
            account.value = null;
            loaded.value = false;
            error.value = '';
            if (isOpen.value) refresh();
        }
    );
</script>

<template>
    <details @toggle="handleToggle" class="mt-4 rounded-lg border border-sky-200/70 bg-sky-50/60 p-3 text-sm dark:border-sky-400/20 dark:bg-sky-500/5">
        <summary class="cursor-pointer select-none font-semibold text-sky-900 dark:text-sky-200">
            流量管理
            <span v-if="account" class="ml-2 text-xs font-normal text-sky-700 dark:text-sky-300">
                {{ account.totalBytes > 0 ? `${formatBytes(account.usedBytes)} / ${formatBytes(account.totalBytes)}` : '不限量' }}
            </span>
        </summary>

        <div v-if="loading" class="mt-3 text-xs text-gray-500">正在读取流量账户…</div>
        <div v-else class="mt-3 space-y-3">
            <p v-if="error" class="rounded-md bg-red-50 px-3 py-2 text-xs text-red-700 dark:bg-red-500/10 dark:text-red-300">
                {{ error }}
            </p>
            <p v-if="notice" class="rounded-md bg-emerald-50 px-3 py-2 text-xs text-emerald-700 dark:bg-emerald-500/10 dark:text-emerald-300">
                {{ notice }}
            </p>

            <div v-if="account" class="space-y-3">
                <div class="flex items-center justify-between gap-3">
                    <span class="text-gray-600 dark:text-gray-300">流量使用</span>
                    <strong class="text-gray-900 dark:text-white">
                        {{ formatBytes(account.usedBytes) }}
                        <span class="font-normal text-gray-500">
                            / {{ account.totalBytes > 0 ? formatBytes(account.totalBytes) : '不限量' }}
                        </span>
                    </strong>
                </div>
                <div v-if="account.totalBytes > 0" class="h-2 overflow-hidden rounded-full bg-gray-200 dark:bg-white/10">
                    <div class="h-full rounded-full bg-sky-600 transition-all" :style="{ width: progress + '%' }" />
                </div>
                <div class="grid grid-cols-2 gap-2 text-xs">
                    <div class="rounded-md bg-white/70 p-2 dark:bg-white/5">
                        <span class="text-gray-500">上传</span>
                        <strong class="mt-1 block text-gray-900 dark:text-white">{{ formatBytes(account.uploadBytes) }}</strong>
                    </div>
                    <div class="rounded-md bg-white/70 p-2 dark:bg-white/5">
                        <span class="text-gray-500">下载</span>
                        <strong class="mt-1 block text-gray-900 dark:text-white">{{ formatBytes(account.downloadBytes) }}</strong>
                    </div>
                    <div class="rounded-md bg-white/70 p-2 dark:bg-white/5">
                        <span class="text-gray-500">剩余流量</span>
                        <strong class="mt-1 block text-gray-900 dark:text-white">{{ account.totalBytes > 0 ? formatBytes(account.remainingBytes) : '不限量' }}</strong>
                    </div>
                    <div class="rounded-md bg-white/70 p-2 dark:bg-white/5">
                        <span class="text-gray-500">订阅组到期</span>
                        <strong class="mt-1 block text-gray-900 dark:text-white">{{ profile.expiresAt || '未设置' }}</strong>
                    </div>
                </div>

                <div class="space-y-2">
                    <div class="flex items-center justify-between gap-2">
                        <span class="font-medium text-gray-700 dark:text-gray-200">已绑定采集来源</span>
                        <span class="text-xs text-gray-500">{{ account.agentCount }} 个 Agent / {{ account.sourceCount }} 个来源</span>
                    </div>
                    <div v-if="account.sources.length === 0" class="text-xs text-gray-500">尚未绑定 Agent。</div>
                    <div
                        v-for="source in account.sources"
                        :key="source.sourceId"
                        class="flex flex-wrap items-center justify-between gap-2 rounded-md bg-white/70 px-2.5 py-2 text-xs dark:bg-white/5"
                    >
                        <div class="min-w-0">
                            <strong class="block truncate text-gray-800 dark:text-gray-100">{{ source.sourceLabel }}</strong>
                            <span class="text-gray-500">{{ source.agentName }} · {{ source.adapterType }}</span>
                        </div>
                        <div class="flex items-center gap-2 text-right">
                            <div>
                                <span :class="sourceStatus(source) === '在线' ? 'text-emerald-600 dark:text-emerald-400' : 'text-amber-600 dark:text-amber-400'">
                                    {{ sourceStatus(source) }}
                                </span>
                                <span class="block text-gray-500">{{ formatDate(source.lastSeenAt) }}</span>
                            </div>
                            <button
                                v-if="source.agentEnabled"
                                type="button"
                                @click="disableAgent(source)"
                                class="rounded border border-red-300 px-2 py-1 text-xs text-red-700 hover:bg-red-50 dark:border-red-400/30 dark:text-red-300 dark:hover:bg-red-500/10"
                            >
                                停用
                            </button>
                        </div>
                    </div>
                </div>

                <div class="grid gap-2 border-t border-sky-200/70 pt-3 dark:border-sky-400/20 sm:grid-cols-2">
                    <label class="text-xs text-gray-600 dark:text-gray-300">
                        总额度（GB，0 = 不限量）
                        <input v-model="totalGiB" type="number" min="0" step="0.1" class="mt-1 w-full rounded-md border border-gray-300 bg-white px-2.5 py-2 text-sm dark:border-white/10 dark:bg-gray-900 dark:text-white" />
                    </label>
                    <div class="flex items-end">
                        <button type="button" :disabled="saving" @click="saveAccount" class="w-full rounded-md bg-sky-700 px-3 py-2 text-sm font-medium text-white hover:bg-sky-800 disabled:opacity-50">
                            {{ saving ? '保存中…' : '保存额度' }}
                        </button>
                    </div>
                </div>
            </div>

            <div v-else class="space-y-2">
                <p class="text-xs text-gray-600 dark:text-gray-300">
                    此订阅组尚未启用自建流量管理。启用后，绑定到该组的 Agent 将共享同一额度。
                </p>
                <label class="block text-xs text-gray-600 dark:text-gray-300">
                    总额度（GB，0 = 不限量）
                    <input v-model="totalGiB" type="number" min="0" step="0.1" class="mt-1 w-full rounded-md border border-gray-300 bg-white px-2.5 py-2 text-sm dark:border-white/10 dark:bg-gray-900 dark:text-white" />
                </label>
                <button type="button" :disabled="saving" @click="saveAccount" class="rounded-md bg-sky-700 px-3 py-2 text-sm font-medium text-white hover:bg-sky-800 disabled:opacity-50">
                    {{ saving ? '创建中…' : '启用流量账户' }}
                </button>
            </div>

            <div v-if="account?.enabled" class="space-y-2 border-t border-sky-200/70 pt-3 dark:border-sky-400/20">
                <strong class="text-xs text-gray-700 dark:text-gray-200">新增 Xray 采集端</strong>
                <div class="grid gap-2 sm:grid-cols-2">
                    <input v-model="agentName" type="text" maxlength="80" placeholder="Agent 名称，例如 ShanDun-De" class="min-w-0 rounded-md border border-gray-300 bg-white px-2.5 py-2 text-sm dark:border-white/10 dark:bg-gray-900 dark:text-white" />
                    <input v-model="sourceLabel" type="text" maxlength="120" placeholder="统计来源，例如 443 用户" class="min-w-0 rounded-md border border-gray-300 bg-white px-2.5 py-2 text-sm dark:border-white/10 dark:bg-gray-900 dark:text-white" />
                </div>
                <p class="text-xs text-gray-500">当前试点默认采集 Xray 入站端口 443、用户等级 1。用户身份只在 VPS 本地解析，不发送 UUID 或 Email。</p>
                <button type="button" :disabled="creatingAgent" @click="createAgent" class="rounded-md border border-sky-700 px-3 py-2 text-sm font-medium text-sky-800 hover:bg-sky-100 disabled:opacity-50 dark:text-sky-200 dark:hover:bg-sky-500/10">
                    {{ creatingAgent ? '创建中…' : '创建 Agent 与来源' }}
                </button>
            </div>

            <div v-if="generatedConfig" class="space-y-2 border-t border-sky-200/70 pt-3 dark:border-sky-400/20">
                <div class="flex items-center justify-between gap-2">
                    <strong class="text-xs text-gray-700 dark:text-gray-200">Agent 一次性配置</strong>
                    <button type="button" @click="copyConfig" class="rounded-md border border-gray-400 px-2.5 py-1.5 text-xs font-medium text-gray-700 hover:bg-gray-100 dark:text-gray-200 dark:hover:bg-white/10">复制 JSON</button>
                    <button type="button" @click="copyInstallCommand" class="rounded-md bg-gray-800 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-black">复制一键安装命令</button>
                </div>
                <textarea :value="generatedConfig" readonly rows="12" class="w-full rounded-md border border-gray-300 bg-white p-2 font-mono text-xs dark:border-white/10 dark:bg-gray-950 dark:text-gray-200" />
                <p class="text-xs text-amber-700 dark:text-amber-300">Token 仅在创建时返回。请立即复制保存；关闭或刷新后无法再次查看，只能重新创建 Agent。</p>
                <p class="text-xs text-gray-500">推荐使用“一键安装命令”：SSH 登录 ShanDun-De 后整段粘贴执行，不需要上传配置文件或打开编辑器。命令只安装 Agent，不改 Xray 配置和防火墙。</p>
            </div>

            <p class="text-xs text-amber-700 dark:text-amber-300">
                注意：启用自建流量账户后，额度只统计绑定 Agent 上报的 VPS 流量，不会自动包含组内机场订阅源的流量。混合订阅组请先确认所有流量都有对应采集来源。
            </p>
            <p class="text-xs text-gray-500">
                到期日沿用订阅组编辑器中的 expiresAt。Agent 离线时保留最近一次可信计数，不把流量清零。
            </p>
        </div>
    </details>
</template>
