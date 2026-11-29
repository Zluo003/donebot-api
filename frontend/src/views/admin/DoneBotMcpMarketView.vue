<template>
  <AppLayout>
    <div class="min-w-0 space-y-5">
      <!-- Page Header -->
      <div class="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 class="text-2xl font-bold">{{ t('admin.mcpMarket.title') }}</h1>
          <p class="mt-1 text-sm text-gray-500">{{ t('admin.mcpMarket.description') }}</p>
        </div>
        <div class="flex flex-wrap items-center gap-2">
          <button type="button" class="btn btn-primary gap-1.5" :disabled="busy" @click="openCreateItem">
            <Icon name="plus" size="sm" />新建 MCP 条目
          </button>
          <button type="button" class="btn btn-secondary gap-1.5" :disabled="busy" @click="reloadAll">
            <Icon name="refresh" size="sm" />刷新
          </button>
        </div>
      </div>

      <!-- Top KPI Summary Cards -->
      <div v-if="summary" class="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <div class="rounded-xl border border-gray-200 bg-white p-4 dark:border-dark-700 dark:bg-dark-800">
          <div class="text-xs text-gray-500">总条目数</div>
          <div class="mt-1 text-2xl font-bold">{{ summary.total_items }}</div>
          <div class="mt-1 text-xs text-gray-500">
            草稿 {{ summary.draft_items }} · 已停用 {{ summary.disabled_items }}
          </div>
        </div>
        <div class="rounded-xl border border-gray-200 bg-white p-4 dark:border-dark-700 dark:bg-dark-800">
          <div class="text-xs text-gray-500">已发布数</div>
          <div class="mt-1 text-2xl font-bold text-emerald-600 dark:text-emerald-400">
            {{ summary.published_items }}
          </div>
          <div class="mt-1 text-xs text-gray-500">共 {{ summary.total_categories }} 个分类</div>
        </div>
        <div class="rounded-xl border border-gray-200 bg-white p-4 dark:border-dark-700 dark:bg-dark-800">
          <div class="text-xs text-gray-500">累计安装数</div>
          <div class="mt-1 text-2xl font-bold">{{ summary.total_installs }}</div>
          <div class="mt-1 text-xs text-gray-500">含多实例连接统计</div>
        </div>
        <div class="rounded-xl border border-gray-200 bg-white p-4 dark:border-dark-700 dark:bg-dark-800">
          <div class="text-xs text-gray-500">探测成功率</div>
          <div class="mt-1 text-2xl font-bold text-primary-600 dark:text-primary-400">
            {{ formatProbeRate(summary.total_probe_ok, summary.total_probe_fail, summary.probe_success_rate) }}
          </div>
          <div class="mt-1 text-xs text-gray-500">
            成功 {{ summary.total_probe_ok }} · 失败 {{ summary.total_probe_fail }}
          </div>
        </div>
      </div>

      <!-- Section Tabs -->
      <div class="flex flex-wrap gap-2 border-b border-gray-200 pb-2 dark:border-dark-700">
        <button
          v-for="section in tabs"
          :key="section.id"
          type="button"
          class="rounded-lg px-3.5 py-2 text-sm font-medium transition"
          :class="
            tab === section.id
              ? 'bg-primary-600 text-white'
              : 'text-gray-600 hover:bg-gray-100 dark:text-gray-300 dark:hover:bg-dark-700'
          "
          @click="tab = section.id"
        >
          {{ section.label }}
        </button>
      </div>

      <p
        v-if="error"
        role="alert"
        class="rounded-lg bg-red-50 px-3.5 py-2.5 text-sm text-red-700 dark:bg-red-900/20 dark:text-red-300"
      >
        {{ error }}
      </p>

      <!-- Tab 1: MCP Catalog Management -->
      <section v-if="tab === 'items'" class="space-y-4">
        <!-- Filter Bar -->
        <div class="flex flex-wrap items-center gap-2.5 rounded-xl border border-gray-200 bg-white p-3.5 dark:border-dark-700 dark:bg-dark-800">
          <input
            v-model="filters.q"
            class="input min-w-[200px] flex-1"
            placeholder="搜索 MCP 名称、Slug、简介或标签"
            @keyup.enter="applyFilters"
          />
          <select v-model="filters.category" class="input w-auto" @change="applyFilters">
            <option value="all">全部分类</option>
            <option v-for="cat in categories" :key="cat.id" :value="cat.slug">
              {{ cat.name }}
            </option>
          </select>
          <select v-model="filters.source" class="input w-auto" @change="applyFilters">
            <option value="all">全部来源</option>
            <option value="official">平台官方</option>
            <option value="donebot">DoneBot 精选</option>
          </select>
          <select v-model="filters.threshold" class="input w-auto" @change="applyFilters">
            <option value="all">全部门槛</option>
            <option value="L1_FREE">L1 个人免费</option>
            <option value="L2_OAUTH">L2 扫码授权</option>
            <option value="L3_BUSINESS">L3 企业商家</option>
          </select>
          <select v-model="filters.status" class="input w-auto" @change="applyFilters">
            <option value="all">全部状态</option>
            <option value="published">已发布</option>
            <option value="draft">草稿</option>
            <option value="disabled">已停用</option>
          </select>
          <button type="button" class="btn btn-secondary" :disabled="itemsLoading" @click="applyFilters">
            查询
          </button>
          <button
            v-if="hasActiveFilters"
            type="button"
            class="btn btn-ghost text-xs text-gray-500"
            :disabled="itemsLoading"
            @click="resetFilters"
          >
            重置
          </button>
        </div>

        <p v-if="itemsLoading" class="py-10 text-center text-sm text-gray-500">加载中…</p>
        <p v-else-if="!items.length" class="py-12 text-center text-sm text-gray-500">
          暂无符合条件的 MCP 条目
        </p>

        <!-- Catalog Table -->
        <div
          v-else
          class="overflow-x-auto rounded-xl border border-gray-200 bg-white dark:border-dark-700 dark:bg-dark-800"
        >
          <table class="w-full divide-y divide-gray-200 text-sm dark:divide-dark-700">
            <thead class="bg-gray-50 text-left text-xs font-medium text-gray-500 dark:bg-dark-900/60 dark:text-gray-400">
              <tr>
                <th class="px-3 py-2.5">名称 &amp; Slug</th>
                <th class="px-2 py-2.5 whitespace-nowrap">分类</th>
                <th class="px-2 py-2.5 whitespace-nowrap">来源与门槛</th>
                <th class="px-2 py-2.5 whitespace-nowrap">运行模式</th>
                <th class="px-2 py-2.5 whitespace-nowrap">版本 &amp; SHA256</th>
                <th class="px-2 py-2.5 whitespace-nowrap">安装 / 探测</th>
                <th class="px-2 py-2.5 whitespace-nowrap">排序</th>
                <th class="px-2 py-2.5 whitespace-nowrap">状态开关</th>
                <th class="px-3 py-2.5 text-right whitespace-nowrap">操作</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-gray-200 dark:divide-dark-700">
              <tr
                v-for="item in items"
                :key="item.id"
                class="transition hover:bg-gray-50/70 dark:hover:bg-dark-700/30"
              >
                <!-- Name & Slug -->
                <td class="px-3 py-3 align-top">
                  <div class="flex items-start gap-2">
                    <img
                      v-if="item.icon_url"
                      :src="item.icon_url"
                      :alt="item.name"
                      class="mt-0.5 h-7 w-7 shrink-0 rounded-lg border border-gray-200 object-contain p-0.5 dark:border-dark-600"
                    />
                    <div
                      v-else
                      class="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-primary-50 text-xs font-bold text-primary-700 dark:bg-primary-900/30 dark:text-primary-300"
                    >
                      {{ (item.name || item.slug || 'M').slice(0, 1).toUpperCase() }}
                    </div>
                    <div class="min-w-0 max-w-[195px]">
                      <div class="flex flex-wrap items-center gap-1.5">
                        <span class="font-semibold text-gray-900 dark:text-white">{{ item.name }}</span>
                        <code class="rounded bg-gray-100 px-1.5 py-0.5 text-[11px] text-gray-600 dark:bg-dark-700 dark:text-gray-300">
                          {{ item.slug }}
                        </code>
                      </div>
                      <p
                        class="mt-0.5 line-clamp-1 text-xs text-gray-500 dark:text-gray-400"
                        :title="item.tagline"
                      >
                        {{ item.tagline }}
                      </p>
                      <div
                        v-if="item.supports_multi_instance || item.requires_ip_whitelist || item.has_high_risk_tools"
                        class="mt-1 flex flex-wrap items-center gap-1"
                      >
                        <span
                          v-if="item.supports_multi_instance"
                          class="rounded bg-blue-50 px-1.5 py-0.5 text-[10px] font-medium text-blue-700 dark:bg-blue-900/20 dark:text-blue-300"
                        >
                          多实例
                        </span>
                        <span
                          v-if="item.requires_ip_whitelist"
                          class="rounded bg-amber-50 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:bg-amber-900/20 dark:text-amber-300"
                        >
                          IP 白名单
                        </span>
                        <span
                          v-if="item.has_high_risk_tools"
                          class="rounded bg-red-50 px-1.5 py-0.5 text-[10px] font-medium text-red-700 dark:bg-red-900/20 dark:text-red-300"
                        >
                          含资金工具 ({{ item.high_risk_tool_count }})
                        </span>
                      </div>
                    </div>
                  </div>
                </td>

                <!-- Category -->
                <td class="px-2 py-3 align-top whitespace-nowrap">
                  <span class="rounded bg-gray-100 px-2 py-0.5 text-xs dark:bg-dark-700">
                    {{ item.category_name || categoryNameById(item.category_id) }}
                  </span>
                </td>

                <!-- Source & Threshold -->
                <td class="px-2 py-3 align-top whitespace-nowrap">
                  <div class="flex flex-col items-start gap-1">
                    <span class="rounded px-1.5 py-0.5 text-[11px] font-medium" :class="sourceBadge(item.source_type)">
                      {{ sourceLabel(item.source_type) }}
                    </span>
                    <span
                      class="rounded px-1.5 py-0.5 text-[11px] font-medium"
                      :class="thresholdBadge(item.threshold_level)"
                      :title="item.threshold_label"
                    >
                      {{ thresholdShortLabel(item.threshold_level) }}
                    </span>
                  </div>
                </td>

                <!-- Runtime -->
                <td class="px-2 py-3 align-top whitespace-nowrap">
                  <span class="rounded px-1.5 py-0.5 text-[11px] font-medium" :class="runtimeBadge(item.runtime_type)">
                    {{ runtimeLabel(item.runtime_type) }}
                  </span>
                  <div class="mt-1 text-[11px] text-gray-500">
                    {{ item.mode_count }} 模式 · {{ item.tool_count }} 工具
                  </div>
                </td>

                <!-- Version & SHA256 -->
                <td class="px-2 py-3 align-top whitespace-nowrap font-mono text-xs">
                  <div class="font-semibold text-gray-900 dark:text-gray-100">v{{ item.version || '1.0.0' }}</div>
                  <div
                    class="mt-1 text-[11px] text-gray-500"
                    :title="item.bundle_sha256 ? `SHA256: ${item.bundle_sha256}` : '无托管脚本包'"
                  >
                    <template v-if="item.bundle_sha256">
                      <span>{{ shortSha(item.bundle_sha256) }}</span>
                      <span v-if="item.bundle_size > 0" class="ml-1 text-gray-400">({{ formatBytes(item.bundle_size) }})</span>
                    </template>
                    <span v-else class="font-sans text-gray-400">—</span>
                  </div>
                </td>

                <!-- Installs & Probe rate -->
                <td class="px-2 py-3 align-top whitespace-nowrap text-xs">
                  <div class="font-medium text-gray-900 dark:text-gray-100">安装 {{ item.install_count }}</div>
                  <div
                    class="mt-1 text-gray-500"
                    :title="
                      item.probe_ok_count + item.probe_fail_count > 0
                        ? `探测成功 ${item.probe_ok_count} / 总计 ${item.probe_ok_count + item.probe_fail_count}`
                        : '暂无探测记录'
                    "
                  >
                    探测 {{ formatProbeRate(item.probe_ok_count, item.probe_fail_count, item.probe_success_rate) }}
                  </div>
                </td>

                <!-- Sort Order -->
                <td class="px-2 py-3 align-top whitespace-nowrap font-mono text-xs text-gray-600 dark:text-gray-300">
                  {{ item.sort_order }}
                </td>

                <!-- Status Toggle -->
                <td class="px-2 py-3 align-top whitespace-nowrap">
                  <div class="flex items-center gap-1.5">
                    <button
                      type="button"
                      role="switch"
                      :aria-checked="item.status === 'published'"
                      :aria-label="item.status === 'published' ? '下架停用' : '一键上架'"
                      class="relative inline-flex h-5 w-9 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 focus:outline-none focus:ring-2 focus:ring-primary-500/50 disabled:cursor-not-allowed disabled:opacity-50"
                      :class="item.status === 'published' ? 'bg-emerald-500' : 'bg-gray-300 dark:bg-dark-600'"
                      :disabled="busy"
                      @click="togglePublishStatus(item)"
                    >
                      <span
                        class="pointer-events-none inline-block h-4 w-4 transform rounded-full bg-white shadow transition duration-200"
                        :class="item.status === 'published' ? 'translate-x-4' : 'translate-x-0'"
                      />
                    </button>
                    <span class="rounded px-1.5 py-0.5 text-[11px] font-medium" :class="statusBadge(item.status)">
                      {{ statusLabel(item.status) }}
                    </span>
                  </div>
                </td>

                <!-- Actions -->
                <td class="px-3 py-3 align-top text-right whitespace-nowrap">
                  <div class="inline-flex flex-nowrap items-center justify-end gap-1">
                    <button
                      type="button"
                      class="btn btn-secondary btn-sm whitespace-nowrap px-2 py-1 text-xs"
                      :disabled="busy"
                      @click="openEditItem(item)"
                    >
                      编辑
                    </button>
                    <button
                      type="button"
                      class="btn btn-secondary btn-sm whitespace-nowrap px-2 py-1 text-xs"
                      :disabled="busy"
                      @click="openBundleModal(item)"
                    >
                      热发布脚本
                    </button>
                    <button
                      type="button"
                      class="btn btn-secondary btn-sm whitespace-nowrap px-2 py-1 text-xs text-red-600"
                      :disabled="busy"
                      @click="deleteItemTarget = item"
                    >
                      删除
                    </button>
                  </div>
                </td>
              </tr>
            </tbody>
          </table>
        </div>

        <!-- Pagination -->
        <div
          v-if="total > pageSize"
          class="flex flex-wrap items-center justify-between gap-3 text-xs text-gray-500"
        >
          <span>共 {{ total }} 条 · 第 {{ page }} / {{ totalPages }} 页</span>
          <div class="flex items-center gap-2">
            <button
              type="button"
              class="btn btn-secondary btn-sm"
              :disabled="itemsLoading || page <= 1"
              @click="goPage(page - 1)"
            >
              上一页
            </button>
            <button
              type="button"
              class="btn btn-secondary btn-sm"
              :disabled="itemsLoading || page >= totalPages"
              @click="goPage(page + 1)"
            >
              下一页
            </button>
          </div>
        </div>
      </section>

      <!-- Tab 2: Category Management -->
      <section v-else-if="tab === 'categories'" class="space-y-4">
        <div class="rounded-xl border border-gray-200 bg-white p-4 dark:border-dark-700 dark:bg-dark-800">
          <h2 class="mb-3 text-sm font-semibold">{{ editingCategory.id ? '编辑分类' : '新增分类' }}</h2>
          <div class="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
            <input v-model.trim="editingCategory.name" class="input" placeholder="分类名称（如：电商与ERP）" />
            <input v-model.trim="editingCategory.slug" class="input font-mono" placeholder="英文标识（如：ecommerce）" />
            <input v-model.trim="editingCategory.icon_key" class="input font-mono" placeholder="图标 Key（选填，如：shop）" />
            <input v-model.trim="editingCategory.description" class="input" placeholder="分类简介（选填）" />
            <div class="flex items-center gap-2.5">
              <input v-model.number="editingCategory.sort_order" type="number" class="input w-24" placeholder="排序" />
              <label class="flex items-center gap-1.5 text-xs whitespace-nowrap">
                <input v-model="editingCategory.enabled" type="checkbox" />启用
              </label>
            </div>
          </div>
          <div class="mt-3 flex gap-2">
            <button type="button" class="btn btn-primary text-sm" :disabled="busy" @click="saveCategory">
              {{ editingCategory.id ? '保存修改' : '添加分类' }}
            </button>
            <button
              v-if="editingCategory.id"
              type="button"
              class="btn btn-secondary text-sm"
              :disabled="busy"
              @click="resetCategoryForm"
            >
              取消编辑
            </button>
          </div>
        </div>

        <p v-if="!categories.length" class="py-10 text-center text-sm text-gray-500">暂无分类</p>
        <div
          v-else
          class="divide-y divide-gray-200 rounded-xl border border-gray-200 bg-white dark:divide-dark-700 dark:border-dark-700 dark:bg-dark-800"
        >
          <div
            v-for="cat in categories"
            :key="cat.id"
            class="flex flex-wrap items-center justify-between gap-3 p-4"
          >
            <div class="min-w-0 flex-1">
              <div class="flex flex-wrap items-center gap-2">
                <span class="font-semibold">{{ cat.name }}</span>
                <code class="rounded bg-gray-100 px-1.5 py-0.5 text-xs dark:bg-dark-700">{{ cat.slug }}</code>
                <span v-if="cat.icon_key" class="rounded bg-gray-100 px-1.5 py-0.5 font-mono text-[11px] text-gray-500 dark:bg-dark-700 dark:text-gray-300">
                  icon: {{ cat.icon_key }}
                </span>
                <span class="text-xs text-gray-500">排序 {{ cat.sort_order }}</span>
                <span
                  class="rounded px-2 py-0.5 text-xs font-medium"
                  :class="
                    cat.enabled
                      ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300'
                      : 'bg-gray-100 text-gray-500 dark:bg-dark-700 dark:text-gray-400'
                  "
                >
                  {{ cat.enabled ? '已启用' : '已停用' }}
                </span>
              </div>
              <p class="mt-1 text-xs text-gray-500">
                {{ cat.description || '无简介' }} · 包含 MCP 条目 {{ cat.item_count ?? 0 }} 个
              </p>
            </div>
            <div class="flex shrink-0 flex-wrap gap-2">
              <button type="button" class="btn btn-secondary btn-sm" :disabled="busy" @click="toggleCategoryEnabled(cat)">
                {{ cat.enabled ? '停用' : '启用' }}
              </button>
              <button type="button" class="btn btn-secondary btn-sm" :disabled="busy" @click="editCategory(cat)">
                编辑
              </button>
              <button
                type="button"
                class="btn btn-secondary btn-sm text-red-600"
                :disabled="busy"
                @click="deleteCategoryTarget = cat"
              >
                删除
              </button>
            </div>
          </div>
        </div>
      </section>
    </div>

    <!-- Create / Edit Item Modal -->
    <McpMarketItemModal
      :show="itemModalOpen"
      :item="editingItemDetail"
      :categories="categories"
      :submitting="itemSubmitting"
      :error="itemModalError"
      @close="itemModalOpen = false"
      @submit="handleItemSubmit"
    />

    <!-- Hot Publish Bundle Modal -->
    <McpMarketBundleModal
      :show="bundleModalOpen"
      :item="bundleTarget"
      :initial-code="bundleInitialCode"
      :loading-detail="bundleLoadingDetail"
      :submitting="bundleSubmitting"
      :result="bundleResult"
      :error="bundleModalError"
      @close="bundleModalOpen = false"
      @submit="handleBundleSubmit"
    />

    <!-- Delete MCP Item Confirm Modal -->
    <BaseDialog
      :show="Boolean(deleteItemTarget)"
      title="确认删除 MCP 条目"
      width="narrow"
      @close="deleteItemTarget = null"
    >
      <div v-if="deleteItemTarget" class="space-y-3 text-sm">
        <p>
          确认永久删除 MCP 条目 <strong>{{ deleteItemTarget.name }}</strong>（<code>{{ deleteItemTarget.slug }}</code>）？
        </p>
        <p class="rounded-lg bg-red-50 px-3 py-2 text-xs text-red-700 dark:bg-red-900/20 dark:text-red-300">
          删除后客户端市场将不再展示该服务，托管脚本包也会一并移除；若只是暂时下架，建议直接关闭状态开关停用。
        </p>
      </div>
      <template #footer>
        <button type="button" class="btn btn-secondary" :disabled="busy" @click="deleteItemTarget = null">
          取消
        </button>
        <button type="button" class="btn btn-danger" :disabled="busy" @click="confirmDeleteItem">
          确认删除
        </button>
      </template>
    </BaseDialog>

    <!-- Delete Category Confirm Modal -->
    <BaseDialog
      :show="Boolean(deleteCategoryTarget)"
      title="确认删除分类"
      width="narrow"
      @close="deleteCategoryTarget = null"
    >
      <div v-if="deleteCategoryTarget" class="space-y-3 text-sm">
        <p>
          确认删除分类 <strong>{{ deleteCategoryTarget.name }}</strong>（<code>{{ deleteCategoryTarget.slug }}</code>）？
        </p>
        <p
          v-if="deleteCategoryTarget.item_count > 0"
          class="rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-800 dark:bg-amber-900/20 dark:text-amber-300"
        >
          该分类下仍有 {{ deleteCategoryTarget.item_count }} 个 MCP 条目，请先将这些条目迁移至其他分类后再删除。
        </p>
      </div>
      <template #footer>
        <button type="button" class="btn btn-secondary" :disabled="busy" @click="deleteCategoryTarget = null">
          取消
        </button>
        <button
          type="button"
          class="btn btn-danger"
          :disabled="busy || (deleteCategoryTarget?.item_count ?? 0) > 0"
          @click="confirmDeleteCategory"
        >
          确认删除
        </button>
      </template>
    </BaseDialog>

    <TotpStepUpDialog :controller="stepUp" />
  </AppLayout>
</template>

<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import AppLayout from '@/components/layout/AppLayout.vue'
import BaseDialog from '@/components/common/BaseDialog.vue'
import Icon from '@/components/icons/Icon.vue'
import TotpStepUpDialog from '@/components/auth/TotpStepUpDialog.vue'
import McpMarketItemModal from '@/components/admin/donebot/McpMarketItemModal.vue'
import McpMarketBundleModal from '@/components/admin/donebot/McpMarketBundleModal.vue'
import { isStepUpCancelled, useStepUp } from '@/composables/useStepUp'
import { useAppStore } from '@/stores/app'
import mcpMarketAdmin, {
  type McpItemStatus,
  type McpMarketAdminItemDetail,
  type McpMarketCategory,
  type McpMarketItemSummary,
  type McpMarketSummary,
  type PublishMcpBundleInput,
  type PublishMcpBundleResult,
  type SaveMcpMarketItemInput
} from '@/api/admin/donebot-mcp-market'
import {
  formatBytes,
  formatProbeRate,
  runtimeBadge,
  runtimeLabel,
  shortSha,
  sourceBadge,
  sourceLabel,
  statusBadge,
  statusLabel,
  thresholdBadge,
  thresholdShortLabel
} from '@/components/admin/donebot/mcpMarketHelpers'

const { t } = useI18n()
const app = useAppStore()
const stepUp = useStepUp()

const tabs = [
  { id: 'items', label: 'MCP 目录管理' },
  { id: 'categories', label: '分类管理' }
] as const

const tab = ref<(typeof tabs)[number]['id']>('items')
const busy = ref(false)
const error = ref('')

const summary = ref<McpMarketSummary | null>(null)
const categories = ref<McpMarketCategory[]>([])

// Catalog state
const items = ref<McpMarketItemSummary[]>([])
const itemsLoading = ref(false)
const total = ref(0)
const page = ref(1)
const pageSize = 20

const filters = reactive({
  q: '',
  category: 'all',
  source: 'all',
  threshold: 'all',
  status: 'all'
})

const hasActiveFilters = computed(() => {
  return (
    filters.q.trim() !== '' ||
    filters.category !== 'all' ||
    filters.source !== 'all' ||
    filters.threshold !== 'all' ||
    filters.status !== 'all'
  )
})

const totalPages = computed(() => Math.max(1, Math.ceil(total.value / pageSize)))

// Category form state
const editingCategory = ref<{
  id?: number
  slug: string
  name: string
  description: string
  icon_key: string
  sort_order: number
  enabled: boolean
}>({
  slug: '',
  name: '',
  description: '',
  icon_key: '',
  sort_order: 50,
  enabled: true
})

// Item Create / Edit modal state
const itemModalOpen = ref(false)
const editingItemDetail = ref<McpMarketAdminItemDetail | null>(null)
const itemSubmitting = ref(false)
const itemModalError = ref('')

// Bundle Hot-Publish modal state
const bundleModalOpen = ref(false)
const bundleTarget = ref<McpMarketItemSummary | null>(null)
const bundleInitialCode = ref('')
const bundleLoadingDetail = ref(false)
const bundleSubmitting = ref(false)
const bundleResult = ref<PublishMcpBundleResult | null>(null)
const bundleModalError = ref('')

// Delete confirmation targets
const deleteItemTarget = ref<McpMarketItemSummary | null>(null)
const deleteCategoryTarget = ref<McpMarketCategory | null>(null)

function errMsg(cause: unknown): string {
  const value = cause as { response?: { data?: { message?: string } }; message?: string }
  return value?.response?.data?.message || value?.message || '操作失败，请重试'
}

function categoryNameById(categoryId: number): string {
  return categories.value.find((c) => c.id === categoryId)?.name || `#${categoryId}`
}

async function loadItems() {
  itemsLoading.value = true
  try {
    const res = await mcpMarketAdmin.items({
      q: filters.q,
      category: filters.category,
      source: filters.source,
      threshold: filters.threshold,
      status: filters.status,
      page: page.value,
      page_size: pageSize
    })
    items.value = res.items || []
    total.value = res.total ?? items.value.length
  } catch (cause) {
    error.value = errMsg(cause)
  } finally {
    itemsLoading.value = false
  }
}

async function reloadAll() {
  busy.value = true
  error.value = ''
  try {
    const [sum, cats] = await Promise.all([mcpMarketAdmin.summary(), mcpMarketAdmin.categories()])
    summary.value = sum
    categories.value = cats || []
    await loadItems()
  } catch (cause) {
    error.value = errMsg(cause)
  } finally {
    busy.value = false
  }
}

function applyFilters() {
  page.value = 1
  void loadItems()
}

function resetFilters() {
  filters.q = ''
  filters.category = 'all'
  filters.source = 'all'
  filters.threshold = 'all'
  filters.status = 'all'
  page.value = 1
  void loadItems()
}

function goPage(nextPage: number) {
  if (nextPage < 1 || nextPage > totalPages.value) return
  page.value = nextPage
  void loadItems()
}

// Create / Edit item
function openCreateItem() {
  editingItemDetail.value = null
  itemModalError.value = ''
  itemModalOpen.value = true
}

async function openEditItem(row: McpMarketItemSummary) {
  busy.value = true
  error.value = ''
  itemModalError.value = ''
  try {
    editingItemDetail.value = await mcpMarketAdmin.getItem(row.id)
    itemModalOpen.value = true
  } catch (cause) {
    error.value = errMsg(cause)
  } finally {
    busy.value = false
  }
}

async function handleItemSubmit(payload: SaveMcpMarketItemInput) {
  itemSubmitting.value = true
  itemModalError.value = ''
  try {
    if (editingItemDetail.value?.id) {
      await stepUp.run(() => mcpMarketAdmin.updateItem(editingItemDetail.value!.id, payload))
      app.showSuccess(`已更新 MCP 条目「${payload.name}」`)
    } else {
      await stepUp.run(() => mcpMarketAdmin.createItem(payload))
      app.showSuccess(`已创建 MCP 条目「${payload.name}」`)
    }
    itemModalOpen.value = false
    await reloadAll()
  } catch (cause) {
    if (!isStepUpCancelled(cause)) {
      itemModalError.value = errMsg(cause)
    }
  } finally {
    itemSubmitting.value = false
  }
}

// One-click publish / disable toggle
async function togglePublishStatus(item: McpMarketItemSummary) {
  const nextStatus: McpItemStatus = item.status === 'published' ? 'disabled' : 'published'
  busy.value = true
  error.value = ''
  try {
    await stepUp.run(() => mcpMarketAdmin.updateStatus(item.id, nextStatus))
    app.showSuccess(nextStatus === 'published' ? `已上架「${item.name}」` : `已停用下架「${item.name}」`)
    await reloadAll()
  } catch (cause) {
    if (!isStepUpCancelled(cause)) error.value = errMsg(cause)
  } finally {
    busy.value = false
  }
}

// Delete item
async function confirmDeleteItem() {
  if (!deleteItemTarget.value) return
  const target = deleteItemTarget.value
  busy.value = true
  error.value = ''
  try {
    await stepUp.run(() => mcpMarketAdmin.deleteItem(target.id))
    app.showSuccess(`已删除 MCP 条目「${target.name}」`)
    deleteItemTarget.value = null
    await reloadAll()
  } catch (cause) {
    if (!isStepUpCancelled(cause)) error.value = errMsg(cause)
  } finally {
    busy.value = false
  }
}

// Bundle hot-publish
async function openBundleModal(item: McpMarketItemSummary) {
  bundleTarget.value = item
  bundleInitialCode.value = ''
  bundleResult.value = null
  bundleModalError.value = ''
  bundleModalOpen.value = true
  if (item.has_bundle) {
    bundleLoadingDetail.value = true
    try {
      const detail = await mcpMarketAdmin.getItem(item.id)
      bundleInitialCode.value = detail.bundle_code || ''
    } catch {
      // Non-blocking: operator can still upload a new file or paste code
    } finally {
      bundleLoadingDetail.value = false
    }
  }
}

async function handleBundleSubmit(payload: PublishMcpBundleInput) {
  if (!bundleTarget.value) return
  const target = bundleTarget.value
  bundleSubmitting.value = true
  bundleModalError.value = ''
  try {
    const res = await stepUp.run(() => mcpMarketAdmin.publishBundle(target.id, payload))
    bundleResult.value = res
    bundleTarget.value = {
      ...target,
      version: res.version,
      has_bundle: true,
      bundle_sha256: res.bundle_sha256,
      bundle_size: res.bundle_size,
      updated_at: res.updated_at || target.updated_at
    }
    app.showSuccess(`已热发布「${target.name}」v${res.version}`)
    await reloadAll()
  } catch (cause) {
    if (!isStepUpCancelled(cause)) {
      bundleModalError.value = errMsg(cause)
    }
  } finally {
    bundleSubmitting.value = false
  }
}

// Categories CRUD
function editCategory(cat: McpMarketCategory) {
  editingCategory.value = {
    id: cat.id,
    slug: cat.slug,
    name: cat.name,
    description: cat.description || '',
    icon_key: cat.icon_key || '',
    sort_order: cat.sort_order ?? 50,
    enabled: Boolean(cat.enabled)
  }
}

function resetCategoryForm() {
  editingCategory.value = {
    slug: '',
    name: '',
    description: '',
    icon_key: '',
    sort_order: 50,
    enabled: true
  }
}

async function saveCategory() {
  error.value = ''
  if (!editingCategory.value.name.trim() || !editingCategory.value.slug.trim()) {
    error.value = '请填写分类名称与英文标识 Slug'
    return
  }
  busy.value = true
  try {
    await stepUp.run(() =>
      mcpMarketAdmin.saveCategory({
        ...(editingCategory.value.id ? { id: editingCategory.value.id } : {}),
        name: editingCategory.value.name.trim(),
        slug: editingCategory.value.slug.trim(),
        description: editingCategory.value.description.trim(),
        icon_key: editingCategory.value.icon_key.trim(),
        sort_order: Number(editingCategory.value.sort_order) || 0,
        enabled: editingCategory.value.enabled
      })
    )
    app.showSuccess('分类已保存')
    resetCategoryForm()
    await reloadAll()
  } catch (cause) {
    if (!isStepUpCancelled(cause)) error.value = errMsg(cause)
  } finally {
    busy.value = false
  }
}

async function toggleCategoryEnabled(cat: McpMarketCategory) {
  busy.value = true
  error.value = ''
  try {
    await stepUp.run(() =>
      mcpMarketAdmin.saveCategory({
        id: cat.id,
        slug: cat.slug,
        name: cat.name,
        description: cat.description,
        icon_key: cat.icon_key,
        sort_order: cat.sort_order,
        enabled: !cat.enabled
      })
    )
    app.showSuccess(cat.enabled ? `已停用分类「${cat.name}」` : `已启用分类「${cat.name}」`)
    await reloadAll()
  } catch (cause) {
    if (!isStepUpCancelled(cause)) error.value = errMsg(cause)
  } finally {
    busy.value = false
  }
}

async function confirmDeleteCategory() {
  if (!deleteCategoryTarget.value) return
  const target = deleteCategoryTarget.value
  busy.value = true
  error.value = ''
  try {
    await stepUp.run(() => mcpMarketAdmin.deleteCategory(target.id))
    app.showSuccess(`已删除分类「${target.name}」`)
    deleteCategoryTarget.value = null
    await reloadAll()
  } catch (cause) {
    if (!isStepUpCancelled(cause)) error.value = errMsg(cause)
  } finally {
    busy.value = false
  }
}

onMounted(reloadAll)
</script>
