<template>
  <BaseDialog
    :show="show"
    :title="item ? `热发布脚本包：${item.name}` : '热发布脚本包'"
    width="wide"
    @close="emit('close')"
  >
    <div v-if="item" class="space-y-4">
      <!-- Current item & bundle status -->
      <div class="rounded-xl border border-gray-200 bg-gray-50 p-3.5 text-xs dark:border-dark-700 dark:bg-dark-900">
        <div class="flex flex-wrap items-center gap-2">
          <strong class="text-sm text-gray-900 dark:text-gray-100">{{ item.name }}</strong>
          <code class="rounded bg-white px-1.5 py-0.5 text-gray-600 dark:bg-dark-800 dark:text-gray-300">{{ item.slug }}</code>
          <span class="rounded px-2 py-0.5 font-medium" :class="runtimeBadge(item.runtime_type)">
            {{ runtimeLabel(item.runtime_type) }}
          </span>
          <span class="text-gray-500">当前版本：<strong>v{{ item.version || '0.0.0' }}</strong></span>
        </div>
        <div class="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-gray-500">
          <span>
            当前 SHA256：
            <code class="font-mono text-gray-700 dark:text-gray-300">{{ item.bundle_sha256 || '未上传脚本包' }}</code>
          </span>
          <span v-if="item.bundle_size > 0">体积：{{ formatBytes(item.bundle_size) }}</span>
        </div>
      </div>

      <!-- Hot-release notice -->
      <p class="rounded-lg bg-primary-50 px-3.5 py-2.5 text-xs text-primary-800 dark:bg-primary-900/20 dark:text-primary-200">
        发布后后端会自动计算 SHA256 与字节大小并立即生效。客户端下次安装或点击「热更新」即可拉取新版单文件 `.mjs` 脚本，无需重新发版客户端。
      </p>

      <p v-if="localError || error" role="alert" class="rounded-lg bg-red-50 px-3.5 py-2.5 text-sm text-red-700 dark:bg-red-900/20 dark:text-red-300">
        {{ localError || error }}
      </p>

      <!-- Result feedback banner -->
      <div
        v-if="result"
        class="rounded-xl border border-emerald-200 bg-emerald-50 p-4 text-sm text-emerald-900 dark:border-emerald-800/60 dark:bg-emerald-900/20 dark:text-emerald-200"
      >
        <div class="flex items-center gap-2 font-semibold">
          <Icon name="checkCircle" size="sm" />
          <span>脚本包热发布成功 · v{{ result.version }}</span>
        </div>
        <div class="mt-2 space-y-1.5 text-xs">
          <div class="flex flex-wrap items-center gap-2">
            <span class="text-emerald-700 dark:text-emerald-300">SHA256：</span>
            <code class="break-all rounded bg-white/80 px-2 py-0.5 font-mono text-emerald-900 dark:bg-dark-900/70 dark:text-emerald-200">
              {{ result.bundle_sha256 }}
            </code>
            <button
              type="button"
              class="btn btn-secondary btn-sm py-0.5 text-[11px]"
              @click="copySha(result.bundle_sha256)"
            >
              {{ copied ? '已复制' : '复制' }}
            </button>
          </div>
          <div>
            <span class="text-emerald-700 dark:text-emerald-300">字节大小：</span>
            <strong>{{ result.bundle_size.toLocaleString() }} B</strong>
            <span class="ml-1 text-emerald-700/80 dark:text-emerald-300/80">({{ formatBytes(result.bundle_size) }})</span>
          </div>
        </div>
      </div>

      <!-- Version input -->
      <div class="grid gap-3 sm:grid-cols-[1fr_auto] sm:items-end">
        <label class="block text-sm">
          <span class="mb-1 block font-medium">新版本号 <span class="text-red-500">*</span></span>
          <input
            v-model.trim="versionInput"
            class="input"
            placeholder="例如：1.0.1"
            autocomplete="off"
            :disabled="submitting"
          />
        </label>
        <button
          type="button"
          class="btn btn-secondary text-xs"
          :disabled="submitting"
          @click="versionInput = bumpPatchVersion(versionInput || item.version)"
        >
          微版本 +1
        </button>
      </div>

      <!-- File upload dropzone -->
      <div
        class="rounded-xl border border-dashed p-4 transition"
        :class="
          dragging
            ? 'border-primary-500 bg-primary-50/50 dark:bg-primary-900/20'
            : 'border-gray-300 bg-gray-50/70 dark:border-dark-600 dark:bg-dark-900/50'
        "
        @dragover.prevent="dragging = true"
        @dragleave.prevent="dragging = false"
        @drop.prevent="onDropFile"
      >
        <div class="flex flex-wrap items-center justify-between gap-3">
          <div>
            <div class="text-sm font-medium text-gray-800 dark:text-gray-200">上传本地脚本文件（.mjs / .js）</div>
            <p class="mt-0.5 text-xs text-gray-500">支持拖拽到此处或点击选择文件，单文件上限 2 MB（零外部依赖 ESM 脚本）。</p>
            <p v-if="selectedFileName" class="mt-1 text-xs text-primary-600 dark:text-primary-400">
              已载入文件：{{ selectedFileName }}
            </p>
          </div>
          <div class="flex items-center gap-2">
            <input
              ref="fileInputRef"
              type="file"
              accept=".mjs,.js,text/javascript,application/javascript"
              class="hidden"
              @change="onFileSelect"
            />
            <button
              type="button"
              class="btn btn-secondary btn-sm"
              :disabled="submitting"
              @click="fileInputRef?.click()"
            >
              <Icon name="upload" size="xs" />选择本地文件
            </button>
            <button
              v-if="codeInput"
              type="button"
              class="btn btn-ghost btn-sm text-gray-500"
              :disabled="submitting"
              @click="clearCode"
            >
              清空
            </button>
          </div>
        </div>
      </div>

      <!-- Direct code paste / edit -->
      <label class="block text-sm">
        <div class="mb-1 flex flex-wrap items-center justify-between gap-2">
          <span class="font-medium">
            脚本代码（直接粘贴或修改） <span class="text-red-500">*</span>
            <span v-if="loadingDetail" class="ml-2 text-xs font-normal text-gray-400">正在加载当前线上脚本…</span>
          </span>
          <span
            class="text-xs font-mono"
            :class="overLimit ? 'font-semibold text-red-600' : 'text-gray-500'"
          >
            {{ codeBytes.toLocaleString() }} B（{{ formatBytes(codeBytes) }} / 2.00 MB）
          </span>
        </div>
        <textarea
          v-model="codeInput"
          rows="14"
          spellcheck="false"
          class="input min-h-[260px] font-mono text-xs leading-5"
          placeholder="// 粘贴单文件 Node.js MCP 脚本代码（如 #!/usr/bin/env node ...）"
          :disabled="submitting"
        />
      </label>
    </div>

    <template #footer>
      <button type="button" class="btn btn-secondary" :disabled="submitting" @click="emit('close')">
        关闭
      </button>
      <button
        type="button"
        class="btn btn-primary"
        :disabled="submitting || !canSubmit"
        @click="handleSubmit"
      >
        {{ submitting ? '正在发布…' : '确认热发布脚本包' }}
      </button>
    </template>
  </BaseDialog>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import BaseDialog from '@/components/common/BaseDialog.vue'
import Icon from '@/components/icons/Icon.vue'
import type {
  McpMarketItemSummary,
  PublishMcpBundleInput,
  PublishMcpBundleResult
} from '@/api/admin/donebot-mcp-market'
import {
  MAX_BUNDLE_BYTES,
  bumpPatchVersion,
  formatBytes,
  runtimeBadge,
  runtimeLabel,
  utf8ByteLength
} from './mcpMarketHelpers'

const props = defineProps<{
  show: boolean
  item: McpMarketItemSummary | null
  initialCode?: string
  loadingDetail?: boolean
  submitting?: boolean
  result?: PublishMcpBundleResult | null
  error?: string
}>()

const emit = defineEmits<{
  (e: 'close'): void
  (e: 'submit', payload: PublishMcpBundleInput): void
}>()

const versionInput = ref('')
const codeInput = ref('')
const selectedFileName = ref('')
const localError = ref('')
const dragging = ref(false)
const copied = ref(false)
const fileInputRef = ref<HTMLInputElement | null>(null)

const codeBytes = computed(() => utf8ByteLength(codeInput.value))
const overLimit = computed(() => codeBytes.value > MAX_BUNDLE_BYTES)
const canSubmit = computed(() => {
  return Boolean(versionInput.value.trim() && codeInput.value.trim() && !overLimit.value)
})

watch(
  () => [props.show, props.item?.id] as const,
  ([open]) => {
    if (open && props.item) {
      versionInput.value = bumpPatchVersion(props.item.version || '1.0.0')
      codeInput.value = props.initialCode || ''
      selectedFileName.value = ''
      localError.value = ''
      copied.value = false
    }
  },
  { immediate: true }
)

watch(
  () => props.initialCode,
  (code) => {
    if (props.show && code && !codeInput.value && !selectedFileName.value) {
      codeInput.value = code
    }
  }
)

function readBundleFile(file: File) {
  localError.value = ''
  if (!/\.(mjs|js)$/i.test(file.name)) {
    localError.value = '仅支持上传 .mjs 或 .js 脚本文件'
    return
  }
  if (file.size > MAX_BUNDLE_BYTES) {
    localError.value = `文件过大（${formatBytes(file.size)}），上限为 2.00 MB`
    return
  }
  const reader = new FileReader()
  reader.onload = () => {
    const content = typeof reader.result === 'string' ? reader.result : ''
    codeInput.value = content
    selectedFileName.value = `${file.name} (${formatBytes(file.size)})`
  }
  reader.onerror = () => {
    localError.value = '读取本地文件失败，请重试'
  }
  reader.readAsText(file, 'utf-8')
}

function onFileSelect(event: Event) {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  if (file) readBundleFile(file)
  input.value = ''
}

function onDropFile(event: DragEvent) {
  dragging.value = false
  const file = event.dataTransfer?.files?.[0]
  if (file) readBundleFile(file)
}

function clearCode() {
  codeInput.value = ''
  selectedFileName.value = ''
  localError.value = ''
}

async function copySha(sha: string) {
  try {
    await navigator.clipboard.writeText(sha)
    copied.value = true
    setTimeout(() => {
      copied.value = false
    }, 2000)
  } catch {
    localError.value = '复制失败，请手动选中复制'
  }
}

function handleSubmit() {
  localError.value = ''
  const version = versionInput.value.trim()
  const code = codeInput.value
  if (!version) {
    localError.value = '请填写新版本号'
    return
  }
  if (!code.trim()) {
    localError.value = '请上传脚本文件或粘贴脚本代码'
    return
  }
  if (utf8ByteLength(code) > MAX_BUNDLE_BYTES) {
    localError.value = '脚本代码超过 2 MB 上限，请精简后再发布'
    return
  }
  emit('submit', { version, bundle_code: code })
}
</script>
