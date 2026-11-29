<template>
  <BaseDialog
    :show="show"
    :title="isEdit ? `编辑 MCP 条目：${item?.name}` : '新建 MCP 条目'"
    width="extra-wide"
    @close="emit('close')"
  >
    <div class="space-y-4">
      <!-- Segmented section navigation -->
      <div class="flex flex-wrap gap-2 border-b border-gray-200 pb-3 dark:border-dark-700">
        <button
          v-for="sec in sections"
          :key="sec.id"
          type="button"
          class="flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-sm font-medium transition"
          :class="
            activeSection === sec.id
              ? 'bg-primary-600 text-white'
              : 'bg-gray-100 text-gray-700 hover:bg-gray-200 dark:bg-dark-700 dark:text-gray-300 dark:hover:bg-dark-600'
          "
          @click="switchSection(sec.id)"
        >
          <span>{{ sec.label }}</span>
          <span
            v-if="sec.badge !== undefined"
            class="rounded-full px-1.5 py-0.2 text-[11px]"
            :class="
              activeSection === sec.id
                ? 'bg-white/20 text-white'
                : 'bg-white text-gray-600 dark:bg-dark-800 dark:text-gray-300'
            "
          >
            {{ sec.badge }}
          </span>
        </button>
      </div>

      <p
        v-if="validationError || error"
        role="alert"
        class="rounded-lg bg-red-50 px-3.5 py-2.5 text-sm text-red-700 dark:bg-red-900/20 dark:text-red-300"
      >
        {{ validationError || error }}
      </p>

      <!-- Section 1: Basic Info -->
      <div v-show="activeSection === 'basic'" class="space-y-4">
        <div class="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          <label class="block text-sm">
            <span class="mb-1 block font-medium">中文名称 <span class="text-red-500">*</span></span>
            <input v-model.trim="form.name" class="input" placeholder="如：高德地图 / 飞书 / 妙手 ERP" />
          </label>
          <label class="block text-sm">
            <span class="mb-1 block font-medium">唯一标识 Slug <span class="text-red-500">*</span></span>
            <input v-model.trim="form.slug" class="input font-mono" placeholder="如：amap-maps" />
            <span class="mt-1 block text-xs text-gray-500">仅建议使用小写字母、数字与连字符</span>
          </label>
          <label class="block text-sm">
            <span class="mb-1 block font-medium">所属分类 <span class="text-red-500">*</span></span>
            <select v-model.number="form.category_id" class="input">
              <option :value="0" disabled>请选择分类</option>
              <option v-for="cat in categories" :key="cat.id" :value="cat.id">
                {{ cat.name }}（{{ cat.slug }}）{{ cat.enabled ? '' : ' [已停用]' }}
              </option>
            </select>
          </label>
        </div>

        <label class="block text-sm">
          <span class="mb-1 block font-medium">一句话简介 <span class="text-red-500">*</span></span>
          <input v-model.trim="form.tagline" class="input" placeholder="例如：国内出行路线规划、周边检索与实时天气查询" />
        </label>

        <label class="block text-sm">
          <span class="mb-1 block font-medium">详细说明</span>
          <textarea
            v-model="form.description"
            rows="3"
            class="input min-h-[76px]"
            placeholder="详细介绍适用场景、前置账号要求、权限边界等"
          />
        </label>

        <div class="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <label class="block text-sm">
            <span class="mb-1 block font-medium">来源类型</span>
            <select v-model="form.source_type" class="input">
              <option value="official">平台官方 (official)</option>
              <option value="donebot">DoneBot 精选 (donebot)</option>
            </select>
          </label>
          <label class="block text-sm">
            <span class="mb-1 block font-medium">接入门槛</span>
            <select v-model="form.threshold_level" class="input" @change="onThresholdChange">
              <option value="L1_FREE">L1 个人免费</option>
              <option value="L2_OAUTH">L2 扫码授权</option>
              <option value="L3_BUSINESS">L3 企业商家</option>
            </select>
          </label>
          <label class="block text-sm">
            <span class="mb-1 block font-medium">运行模式</span>
            <select v-model="form.runtime_type" class="input">
              <option value="remote_http">远程 HTTP (remote_http)</option>
              <option value="managed_bundle">托管脚本包 (managed_bundle)</option>
              <option value="dual">双模式 (dual)</option>
            </select>
          </label>
          <label class="block text-sm">
            <span class="mb-1 block font-medium">发布状态</span>
            <select v-model="form.status" class="input">
              <option value="published">已发布 (published)</option>
              <option value="draft">草稿 (draft)</option>
              <option value="disabled">已停用 (disabled)</option>
            </select>
          </label>
        </div>

        <div class="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <label class="block text-sm sm:col-span-2">
            <span class="mb-1 block font-medium">门槛展示文案</span>
            <input v-model.trim="form.threshold_label" class="input" placeholder="例如：个人免费 · 3 分钟拿 Key" />
          </label>
          <label class="block text-sm">
            <span class="mb-1 block font-medium">版本号</span>
            <input v-model.trim="form.version" class="input font-mono" placeholder="1.0.0" />
          </label>
          <label class="block text-sm">
            <span class="mb-1 block font-medium">排序权重</span>
            <input v-model.number="form.sort_order" type="number" class="input" placeholder="100" />
          </label>
        </div>

        <div class="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          <label class="block text-sm">
            <span class="mb-1 block font-medium">图标 Key</span>
            <input v-model.trim="form.icon_key" class="input font-mono" placeholder="如：amap / feishu / erp" />
          </label>
          <label class="block text-sm">
            <span class="mb-1 block font-medium">图标 URL（选填）</span>
            <div class="flex items-center gap-2">
              <input v-model.trim="form.icon_url" type="url" class="input flex-1" placeholder="https://.../icon.png" />
              <img
                v-if="form.icon_url"
                :src="form.icon_url"
                alt="icon"
                class="h-9 w-9 shrink-0 rounded-lg border border-gray-200 object-contain p-1 dark:border-dark-600"
              />
            </div>
          </label>
          <label class="block text-sm">
            <span class="mb-1 block font-medium">最低客户端版本（选填）</span>
            <input v-model.trim="form.min_client_version" class="input font-mono" placeholder="如：0.2.0" />
          </label>
        </div>

        <div class="grid gap-4 sm:grid-cols-2">
          <label class="block text-sm">
            <span class="mb-1 block font-medium">官方控制台 URL</span>
            <input v-model.trim="form.console_url" type="url" class="input" placeholder="https://console.amap.com/dev/key/app" />
          </label>
          <label class="block text-sm">
            <span class="mb-1 block font-medium">官方文档 URL</span>
            <input v-model.trim="form.docs_url" type="url" class="input" placeholder="https://lbs.amap.com/api/mcp-server/gettingstarted" />
          </label>
        </div>

        <div class="grid gap-4 sm:grid-cols-2">
          <label class="block text-sm">
            <span class="mb-1 block font-medium">标签（英文逗号或中文逗号分隔）</span>
            <input v-model="tagsText" class="input" placeholder="地图, 出行, 天气, 路线规划" />
            <div v-if="parsedTags.length" class="mt-1.5 flex flex-wrap gap-1.5">
              <span
                v-for="tag in parsedTags"
                :key="tag"
                class="rounded bg-gray-100 px-2 py-0.5 text-xs text-gray-700 dark:bg-dark-700 dark:text-gray-300"
              >
                #{{ tag }}
              </span>
            </div>
          </label>
          <label class="block text-sm">
            <span class="mb-1 block font-medium">推荐关联 Bot Slugs（逗号分隔，选填）</span>
            <input v-model="recommendedBotsText" class="input font-mono" placeholder="travel-assistant, ecommerce-ops" />
          </label>
        </div>

        <div class="space-y-3 rounded-xl border border-gray-200 bg-gray-50/70 p-3.5 dark:border-dark-700 dark:bg-dark-900/50">
          <div class="flex flex-wrap items-center gap-6">
            <label class="flex items-center gap-2 text-sm font-medium">
              <input v-model="form.supports_multi_instance" type="checkbox" />
              支持多实例（允许用户按不同店铺/账号别名重复连接，如 ERP 多店铺）
            </label>
            <label class="flex items-center gap-2 text-sm font-medium">
              <input v-model="form.requires_ip_whitelist" type="checkbox" />
              需要配置 IP 白名单
            </label>
          </div>
          <label v-if="form.requires_ip_whitelist" class="block text-sm">
            <span class="mb-1 block font-medium">IP 白名单提示文案</span>
            <textarea
              v-model="form.ip_whitelist_hint"
              rows="2"
              class="input min-h-[60px]"
              placeholder="例如：开放平台开启 IP 白名单时，请将本机或 DoneBot Cloud 出口公网 IP 添加到白名单。"
            />
          </label>
        </div>
      </div>

      <!-- Section 2: Setup Steps -->
      <div v-show="activeSection === 'steps'" class="space-y-3">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h4 class="text-sm font-semibold">手把手获取凭据引导步骤（setup_steps）</h4>
            <p class="text-xs text-gray-500">客户端详情页和向导面板将按序号展示这些步骤，帮助非技术用户 3 分钟内完成申请。</p>
          </div>
          <div class="flex gap-2">
            <button type="button" class="btn btn-secondary btn-sm" @click="addSetupStep">
              <Icon name="plus" size="xs" />添加步骤
            </button>
          </div>
        </div>

        <div v-if="!form.setup_steps.length" class="rounded-xl border border-dashed border-gray-300 py-8 text-center text-sm text-gray-500 dark:border-dark-600">
          暂未配置引导步骤，点击右上角「添加步骤」开始编写。
        </div>

        <div v-else class="space-y-3">
          <div
            v-for="(step, idx) in form.setup_steps"
            :key="idx"
            class="rounded-xl border border-gray-200 bg-white p-3.5 dark:border-dark-700 dark:bg-dark-800/60"
          >
            <div class="mb-2.5 flex items-center justify-between gap-2">
              <span class="rounded-full bg-primary-100 px-2.5 py-0.5 text-xs font-semibold text-primary-700 dark:bg-primary-900/30 dark:text-primary-300">
                第 {{ idx + 1 }} 步
              </span>
              <div class="flex items-center gap-1">
                <button
                  type="button"
                  class="btn btn-ghost btn-sm px-2"
                  :disabled="idx === 0"
                  title="上移"
                  @click="moveStep(idx, -1)"
                >
                  <Icon name="arrowUp" size="xs" />
                </button>
                <button
                  type="button"
                  class="btn btn-ghost btn-sm px-2"
                  :disabled="idx === form.setup_steps.length - 1"
                  title="下移"
                  @click="moveStep(idx, 1)"
                >
                  <Icon name="arrowDown" size="xs" />
                </button>
                <button
                  type="button"
                  class="btn btn-ghost btn-sm px-2 text-red-600"
                  title="删除"
                  @click="removeStep(idx)"
                >
                  <Icon name="trash" size="xs" />
                </button>
              </div>
            </div>

            <div class="grid gap-3 sm:grid-cols-2">
              <label class="block text-xs">
                <span class="mb-1 block font-medium text-gray-700 dark:text-gray-300">步骤标题 <span class="text-red-500">*</span></span>
                <input v-model.trim="step.title" class="input py-1.5 text-sm" placeholder="如：打开高德开放平台创建应用" />
              </label>
              <label class="block text-xs">
                <span class="mb-1 block font-medium text-gray-700 dark:text-gray-300">贴士 / 注意事项（选填）</span>
                <input v-model.trim="step.tip" class="input py-1.5 text-sm" placeholder="如：平台类型务必选择「Web 服务」" />
              </label>
            </div>
            <label class="mt-2.5 block text-xs">
              <span class="mb-1 block font-medium text-gray-700 dark:text-gray-300">详细说明 <span class="text-red-500">*</span></span>
              <textarea v-model="step.description" rows="2" class="input min-h-[56px] py-1.5 text-sm" placeholder="说明用户需要点击哪些按钮、复制哪些字段" />
            </label>
            <div class="mt-2.5 grid gap-3 sm:grid-cols-2">
              <label class="block text-xs">
                <span class="mb-1 block font-medium text-gray-700 dark:text-gray-300">直达按钮文案（选填）</span>
                <input v-model.trim="step.link_label" class="input py-1.5 text-sm" placeholder="如：前往高德控制台" />
              </label>
              <label class="block text-xs">
                <span class="mb-1 block font-medium text-gray-700 dark:text-gray-300">直达链接 URL（选填）</span>
                <input v-model.trim="step.link_url" type="url" class="input py-1.5 text-sm" placeholder="https://..." />
              </label>
            </div>
          </div>
        </div>
      </div>

      <!-- Section 3: Modes & Form Fields -->
      <div v-show="activeSection === 'modes'" class="space-y-3">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h4 class="text-sm font-semibold">运行模式与动态表单字段配置（modes）</h4>
            <p class="text-xs text-gray-500">支持可视化逐项配置，也可切换至 JSON 源码批量编辑并实时校验字段结构。</p>
          </div>
          <div class="flex flex-wrap items-center gap-2">
            <div class="inline-flex rounded-lg border border-gray-200 p-0.5 dark:border-dark-600">
              <button
                type="button"
                class="rounded-md px-2.5 py-1 text-xs font-medium transition"
                :class="modesEditorView === 'visual' ? 'bg-primary-600 text-white' : 'text-gray-600 dark:text-gray-300'"
                @click="switchModesView('visual')"
              >
                可视化编辑
              </button>
              <button
                type="button"
                class="rounded-md px-2.5 py-1 text-xs font-medium transition"
                :class="modesEditorView === 'json' ? 'bg-primary-600 text-white' : 'text-gray-600 dark:text-gray-300'"
                @click="switchModesView('json')"
              >
                JSON 源码
              </button>
            </div>
            <template v-if="modesEditorView === 'visual'">
              <button type="button" class="btn btn-secondary btn-sm" @click="addMode('remote_http')">
                + 远程 HTTP 模式
              </button>
              <button type="button" class="btn btn-secondary btn-sm" @click="addMode('managed_bundle')">
                + 托管脚本包模式
              </button>
            </template>
            <template v-else>
              <button type="button" class="btn btn-secondary btn-sm" @click="formatModesJson">格式化 JSON</button>
            </template>
          </div>
        </div>

        <!-- Visual Modes Editor -->
        <template v-if="modesEditorView === 'visual'">
          <div v-if="!form.modes.length" class="rounded-xl border border-dashed border-gray-300 py-8 text-center text-sm text-gray-500 dark:border-dark-600">
            至少需要配置 1 个运行模式，请点击上方按钮添加。
          </div>

          <div v-else class="space-y-4">
            <div
              v-for="(mode, mIdx) in form.modes"
              :key="mIdx"
              class="rounded-xl border border-gray-200 bg-white p-4 space-y-3 dark:border-dark-700 dark:bg-dark-800/60"
            >
              <div class="flex flex-wrap items-center justify-between gap-2 border-b border-gray-100 pb-2.5 dark:border-dark-700">
                <div class="flex items-center gap-2">
                  <span class="text-sm font-semibold">模式 #{{ mIdx + 1 }}</span>
                  <span class="rounded px-2 py-0.5 text-xs font-medium" :class="runtimeBadge(mode.runtime_type)">
                    {{ runtimeLabel(mode.runtime_type) }}
                  </span>
                  <span
                    v-if="mode.recommended"
                    class="rounded bg-amber-100 px-2 py-0.5 text-xs font-medium text-amber-800 dark:bg-amber-900/30 dark:text-amber-300"
                  >
                    推荐
                  </span>
                </div>
                <div class="flex items-center gap-1">
                  <button type="button" class="btn btn-ghost btn-sm px-2" :disabled="mIdx === 0" @click="moveMode(mIdx, -1)">
                    <Icon name="arrowUp" size="xs" />
                  </button>
                  <button
                    type="button"
                    class="btn btn-ghost btn-sm px-2"
                    :disabled="mIdx === form.modes.length - 1"
                    @click="moveMode(mIdx, 1)"
                  >
                    <Icon name="arrowDown" size="xs" />
                  </button>
                  <button type="button" class="btn btn-ghost btn-sm px-2 text-red-600" @click="removeMode(mIdx)">
                    <Icon name="trash" size="xs" />
                  </button>
                </div>
              </div>

              <div class="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                <label class="block text-xs">
                  <span class="mb-1 block font-medium text-gray-700 dark:text-gray-300">模式 ID <span class="text-red-500">*</span></span>
                  <input v-model.trim="mode.id" class="input py-1.5 font-mono text-xs" placeholder="official-http / self-built" />
                </label>
                <label class="block text-xs">
                  <span class="mb-1 block font-medium text-gray-700 dark:text-gray-300">模式名称 (label) <span class="text-red-500">*</span></span>
                  <input v-model.trim="mode.label" class="input py-1.5 text-sm" placeholder="如：企业自建应用（推荐）" />
                </label>
                <label class="block text-xs">
                  <span class="mb-1 block font-medium text-gray-700 dark:text-gray-300">运行时类型</span>
                  <select v-model="mode.runtime_type" class="input py-1.5 text-xs" @change="onModeRuntimeChange(mode)">
                    <option value="remote_http">remote_http（远程 HTTP/SSE）</option>
                    <option value="managed_bundle">managed_bundle（托管脚本包）</option>
                  </select>
                </label>
                <div class="flex items-end pb-1.5">
                  <label class="flex items-center gap-2 text-xs font-medium">
                    <input v-model="mode.recommended" type="checkbox" />设为默认推荐模式
                  </label>
                </div>
              </div>

              <label class="block text-xs">
                <span class="mb-1 block font-medium text-gray-700 dark:text-gray-300">模式说明（选填）</span>
                <input v-model.trim="mode.description" class="input py-1.5 text-sm" placeholder="向用户解释何时优先选用该模式" />
              </label>

              <!-- Remote HTTP config -->
              <div
                v-if="mode.runtime_type === 'remote_http' && mode.remote_config"
                class="rounded-lg border border-cyan-200/70 bg-cyan-50/40 p-3 space-y-2.5 dark:border-cyan-900/40 dark:bg-cyan-950/20"
              >
                <div class="text-xs font-semibold text-cyan-800 dark:text-cyan-300">远程端点配置 (remote_config)</div>
                <div class="grid gap-3 sm:grid-cols-[160px_1fr]">
                  <label class="block text-xs">
                    <span class="mb-1 block font-medium">传输协议</span>
                    <select v-model="mode.remote_config.transport" class="input py-1.5 text-xs">
                      <option value="http">Streamable HTTP (http)</option>
                      <option value="sse">SSE (sse)</option>
                    </select>
                  </label>
                  <label class="block text-xs">
                    <span class="mb-1 block font-medium">URL 模板 <span class="text-red-500">*</span></span>
                    <input
                      v-model.trim="mode.remote_config.url_template"
                      class="input py-1.5 font-mono text-xs"
                      placeholder="https://mcp.amap.com/mcp?key={{AMAP_KEY}}"
                    />
                  </label>
                </div>

                <!-- Headers key-value list -->
                <div class="space-y-1.5">
                  <div class="flex items-center justify-between">
                    <span class="text-xs font-medium text-gray-600 dark:text-gray-300">自定义请求头模板 (headers_template，支持 &#123;&#123;VAR&#125;&#125;)</span>
                    <button type="button" class="text-xs font-medium text-primary-600 hover:underline" @click="addHeaderEntry(mode)">
                      + 添加 Header
                    </button>
                  </div>
                  <div
                    v-for="(entry, hIdx) in getHeaderEntries(mode)"
                    :key="hIdx"
                    class="grid gap-2 sm:grid-cols-[1fr_1.5fr_auto]"
                  >
                    <input
                      :value="entry.key"
                      class="input py-1 font-mono text-xs"
                      placeholder="Authorization"
                      @input="updateHeaderEntry(mode, hIdx, ($event.target as HTMLInputElement).value, entry.value)"
                    />
                    <input
                      :value="entry.value"
                      class="input py-1 font-mono text-xs"
                      placeholder="Bearer {{API_TOKEN}}"
                      @input="updateHeaderEntry(mode, hIdx, entry.key, ($event.target as HTMLInputElement).value)"
                    />
                    <button type="button" class="btn btn-ghost btn-sm px-2 text-red-600" @click="removeHeaderEntry(mode, hIdx)">
                      <Icon name="x" size="xs" />
                    </button>
                  </div>
                </div>
              </div>

              <!-- Fields editor -->
              <div class="space-y-2">
                <div class="flex items-center justify-between">
                  <span class="text-xs font-semibold text-gray-700 dark:text-gray-200">
                    表单字段（{{ mode.fields.length }} 个）
                  </span>
                  <button type="button" class="btn btn-secondary btn-sm py-1 text-xs" @click="addField(mode)">
                    <Icon name="plus" size="xs" />添加字段
                  </button>
                </div>

                <div v-if="!mode.fields.length" class="rounded-lg border border-dashed border-gray-200 py-4 text-center text-xs text-gray-400 dark:border-dark-700">
                  此模式暂无输入字段
                </div>

                <div v-else class="space-y-2">
                  <div
                    v-for="(field, fIdx) in mode.fields"
                    :key="fIdx"
                    class="rounded-lg border border-gray-200 bg-gray-50/70 p-2.5 dark:border-dark-700 dark:bg-dark-900/50"
                  >
                    <div class="grid gap-2 sm:grid-cols-2 lg:grid-cols-[1.2fr_1.1fr_110px_auto_auto]">
                      <input v-model.trim="field.key" class="input py-1 font-mono text-xs" placeholder="字段 Key（如 AMAP_KEY）*" />
                      <input v-model.trim="field.label" class="input py-1 text-xs" placeholder="展示名称（如 高德 Key）*" />
                      <select v-model="field.input_type" class="input py-1 text-xs">
                        <option value="text">text</option>
                        <option value="password">password</option>
                        <option value="url">url</option>
                      </select>
                      <div class="flex items-center gap-3 px-1 text-xs">
                        <label class="flex items-center gap-1 whitespace-nowrap">
                          <input v-model="field.secret" type="checkbox" />加密 Vault
                        </label>
                        <label class="flex items-center gap-1 whitespace-nowrap">
                          <input v-model="field.required" type="checkbox" />必填
                        </label>
                      </div>
                      <div class="flex items-center justify-end gap-0.5">
                        <button type="button" class="btn btn-ghost btn-sm px-1.5" :disabled="fIdx === 0" @click="moveField(mode, fIdx, -1)">
                          <Icon name="arrowUp" size="xs" />
                        </button>
                        <button
                          type="button"
                          class="btn btn-ghost btn-sm px-1.5"
                          :disabled="fIdx === mode.fields.length - 1"
                          @click="moveField(mode, fIdx, 1)"
                        >
                          <Icon name="arrowDown" size="xs" />
                        </button>
                        <button type="button" class="btn btn-ghost btn-sm px-1.5 text-red-600" @click="removeField(mode, fIdx)">
                          <Icon name="trash" size="xs" />
                        </button>
                      </div>
                    </div>
                    <div class="mt-2 grid gap-2 sm:grid-cols-3">
                      <input v-model.trim="field.placeholder" class="input py-1 text-xs" placeholder="占位提示 placeholder（选填）" />
                      <input v-model.trim="field.default" class="input py-1 font-mono text-xs" placeholder="默认值 default（选填）" />
                      <input v-model.trim="field.help_text" class="input py-1 text-xs" placeholder="帮助提示 help_text（选填）" />
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </template>

        <!-- JSON Modes Editor -->
        <template v-else>
          <div
            class="rounded-lg px-3 py-2 text-xs"
            :class="
              modesJsonStatus.ok
                ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-900/20 dark:text-emerald-300'
                : 'bg-red-50 text-red-700 dark:bg-red-900/20 dark:text-red-300'
            "
          >
            <template v-if="modesJsonStatus.ok">
              ✓ JSON 结构校验通过：共 {{ modesJsonStatus.modeCount }} 个模式，{{ modesJsonStatus.fieldCount }} 个字段
            </template>
            <template v-else>
              ✗ 校验错误：{{ modesJsonStatus.error }}
            </template>
          </div>
          <textarea
            v-model="modesJsonText"
            rows="16"
            spellcheck="false"
            class="input min-h-[300px] font-mono text-xs leading-5"
          />
        </template>
      </div>

      <!-- Section 4: Tools -->
      <div v-show="activeSection === 'tools'" class="space-y-3">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h4 class="text-sm font-semibold">能力与工具清单配置（tools）</h4>
            <p class="text-xs text-gray-500">声明该 MCP 提供的工具及风险等级（L0_READ 只读 / L1_WRITE 写入 / L2_FUNDS 资金高危）。</p>
          </div>
          <div class="flex flex-wrap items-center gap-2">
            <div class="inline-flex rounded-lg border border-gray-200 p-0.5 dark:border-dark-600">
              <button
                type="button"
                class="rounded-md px-2.5 py-1 text-xs font-medium transition"
                :class="toolsEditorView === 'visual' ? 'bg-primary-600 text-white' : 'text-gray-600 dark:text-gray-300'"
                @click="switchToolsView('visual')"
              >
                可视化编辑
              </button>
              <button
                type="button"
                class="rounded-md px-2.5 py-1 text-xs font-medium transition"
                :class="toolsEditorView === 'json' ? 'bg-primary-600 text-white' : 'text-gray-600 dark:text-gray-300'"
                @click="switchToolsView('json')"
              >
                JSON 源码
              </button>
            </div>
            <button v-if="toolsEditorView === 'visual'" type="button" class="btn btn-secondary btn-sm" @click="addTool">
              <Icon name="plus" size="xs" />添加工具
            </button>
            <button v-else type="button" class="btn btn-secondary btn-sm" @click="formatToolsJson">
              格式化 JSON
            </button>
          </div>
        </div>

        <!-- Visual Tools Editor -->
        <template v-if="toolsEditorView === 'visual'">
          <div v-if="!form.tools.length" class="rounded-xl border border-dashed border-gray-300 py-8 text-center text-sm text-gray-500 dark:border-dark-600">
            暂未声明工具列表，点击「添加工具」逐项录入或切换至 JSON 源码批量粘贴。
          </div>

          <div v-else class="space-y-2.5">
            <div
              v-for="(tool, tIdx) in form.tools"
              :key="tIdx"
              class="rounded-xl border border-gray-200 bg-white p-3 dark:border-dark-700 dark:bg-dark-800/60"
            >
              <div class="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-[1.2fr_1fr_165px_auto]">
                <input v-model.trim="tool.name" class="input py-1.5 font-mono text-xs" placeholder="工具名（如 feishu_send_message）*" />
                <input v-model.trim="tool.title" class="input py-1.5 text-xs" placeholder="中文简称（选填，如 发送飞书消息）" />
                <div class="flex items-center gap-1.5">
                  <select v-model="tool.risk_level" class="input py-1.5 text-xs">
                    <option value="L0_READ">L0_READ 只读</option>
                    <option value="L1_WRITE">L1_WRITE 写入</option>
                    <option value="L2_FUNDS">L2_FUNDS 资金高危</option>
                  </select>
                </div>
                <div class="flex items-center justify-end gap-0.5">
                  <span class="mr-1 rounded px-2 py-0.5 text-[11px] font-medium whitespace-nowrap" :class="riskBadge(tool.risk_level)">
                    {{ riskLabel(tool.risk_level) }}
                  </span>
                  <button type="button" class="btn btn-ghost btn-sm px-1.5" :disabled="tIdx === 0" @click="moveTool(tIdx, -1)">
                    <Icon name="arrowUp" size="xs" />
                  </button>
                  <button
                    type="button"
                    class="btn btn-ghost btn-sm px-1.5"
                    :disabled="tIdx === form.tools.length - 1"
                    @click="moveTool(tIdx, 1)"
                  >
                    <Icon name="arrowDown" size="xs" />
                  </button>
                  <button type="button" class="btn btn-ghost btn-sm px-1.5 text-red-600" @click="removeTool(tIdx)">
                    <Icon name="trash" size="xs" />
                  </button>
                </div>
              </div>
              <div class="mt-2 grid gap-2.5 sm:grid-cols-2">
                <input v-model.trim="tool.description" class="input py-1.5 text-xs" placeholder="工具能力说明 description *" />
                <input v-model.trim="tool.risk_note" class="input py-1.5 text-xs" placeholder="风险提示 risk_note（选填，资金类建议填写）" />
              </div>
            </div>
          </div>
        </template>

        <!-- JSON Tools Editor -->
        <template v-else>
          <div
            class="rounded-lg px-3 py-2 text-xs"
            :class="
              toolsJsonStatus.ok
                ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-900/20 dark:text-emerald-300'
                : 'bg-red-50 text-red-700 dark:bg-red-900/20 dark:text-red-300'
            "
          >
            <template v-if="toolsJsonStatus.ok">
              ✓ JSON 结构校验通过：共 {{ toolsJsonStatus.count }} 个工具
            </template>
            <template v-else>
              ✗ 校验错误：{{ toolsJsonStatus.error }}
            </template>
          </div>
          <textarea
            v-model="toolsJsonText"
            rows="16"
            spellcheck="false"
            class="input min-h-[300px] font-mono text-xs leading-5"
          />
        </template>
      </div>
    </div>

    <template #footer>
      <button type="button" class="btn btn-secondary" :disabled="submitting" @click="emit('close')">
        取消
      </button>
      <button type="button" class="btn btn-primary" :disabled="submitting" @click="handleSubmit">
        {{ submitting ? '保存中…' : isEdit ? '保存修改' : '创建条目' }}
      </button>
    </template>
  </BaseDialog>
</template>

<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue'
import BaseDialog from '@/components/common/BaseDialog.vue'
import Icon from '@/components/icons/Icon.vue'
import type {
  McpMarketAdminItemDetail,
  McpMarketCategory,
  McpModeConfig,
  McpModeRuntimeType,
  McpSetupStep,
  McpThresholdLevel,
  McpToolSpec,
  SaveMcpMarketItemInput
} from '@/api/admin/donebot-mcp-market'
import {
  createBundleModeTemplate,
  createRemoteModeTemplate,
  defaultThresholdCopy,
  riskBadge,
  riskLabel,
  runtimeBadge,
  runtimeLabel,
  validateModesConfig,
  validateToolsConfig
} from './mcpMarketHelpers'

type SectionId = 'basic' | 'steps' | 'modes' | 'tools'

const props = defineProps<{
  show: boolean
  item: McpMarketAdminItemDetail | null
  categories: McpMarketCategory[]
  submitting?: boolean
  error?: string
}>()

const emit = defineEmits<{
  (e: 'close'): void
  (e: 'submit', payload: SaveMcpMarketItemInput): void
}>()

const isEdit = computed(() => Boolean(props.item?.id))
const activeSection = ref<SectionId>('basic')
const validationError = ref('')

const modesEditorView = ref<'visual' | 'json'>('visual')
const modesJsonText = ref('[]')
const toolsEditorView = ref<'visual' | 'json'>('visual')
const toolsJsonText = ref('[]')

const tagsText = ref('')
const recommendedBotsText = ref('')

const form = reactive<SaveMcpMarketItemInput>({
  slug: '',
  category_id: 0,
  name: '',
  tagline: '',
  description: '',
  icon_key: '',
  icon_url: '',
  source_type: 'donebot',
  threshold_level: 'L1_FREE',
  threshold_label: defaultThresholdCopy('L1_FREE'),
  runtime_type: 'remote_http',
  version: '1.0.0',
  min_client_version: '',
  supports_multi_instance: false,
  requires_ip_whitelist: false,
  ip_whitelist_hint: '',
  console_url: '',
  docs_url: '',
  setup_steps: [],
  modes: [],
  tools: [],
  tags: [],
  recommended_bot_slugs: [],
  sort_order: 100,
  status: 'draft'
})

// Keep editable header key-value pairs per mode object reference so empty keys remain editable.
const headerRowsMap = new WeakMap<McpModeConfig, Array<{ key: string; value: string }>>()
const headerRowsVersion = ref(0)

function getHeaderEntries(mode: McpModeConfig): Array<{ key: string; value: string }> {
  void headerRowsVersion.value
  let rows = headerRowsMap.get(mode)
  if (!rows) {
    rows = Object.entries(mode.remote_config?.headers_template || {}).map(([key, value]) => ({ key, value }))
    headerRowsMap.set(mode, rows)
  }
  return rows
}

function syncHeadersToMode(mode: McpModeConfig) {
  if (!mode.remote_config) return
  const rows = headerRowsMap.get(mode) || []
  const headers: Record<string, string> = {}
  for (const row of rows) {
    const k = row.key.trim()
    if (k) headers[k] = row.value
  }
  mode.remote_config.headers_template = headers
  headerRowsVersion.value++
}

function addHeaderEntry(mode: McpModeConfig) {
  const rows = getHeaderEntries(mode)
  rows.push({ key: '', value: '' })
  headerRowsVersion.value++
}

function updateHeaderEntry(mode: McpModeConfig, index: number, key: string, value: string) {
  const rows = getHeaderEntries(mode)
  if (rows[index]) {
    rows[index].key = key
    rows[index].value = value
  }
  syncHeadersToMode(mode)
}

function removeHeaderEntry(mode: McpModeConfig, index: number) {
  const rows = getHeaderEntries(mode)
  rows.splice(index, 1)
  syncHeadersToMode(mode)
}

function splitCommaList(text: string): string[] {
  return Array.from(
    new Set(
      text
        .split(/[,，\n]/)
        .map((s) => s.trim())
        .filter(Boolean)
    )
  )
}

const parsedTags = computed(() => splitCommaList(tagsText.value))

const sections = computed(() => [
  { id: 'basic' as const, label: '基础信息' },
  { id: 'steps' as const, label: '连接引导步骤', badge: form.setup_steps.length },
  { id: 'modes' as const, label: '运行模式与字段', badge: form.modes.length },
  { id: 'tools' as const, label: '工具清单', badge: form.tools.length }
])

const modesJsonStatus = computed(() => {
  try {
    const parsed = JSON.parse(modesJsonText.value)
    const checked = validateModesConfig(parsed)
    if (!checked.ok) return { ok: false as const, error: checked.error }
    const fieldCount = checked.value.reduce((acc, m) => acc + (m.fields?.length || 0), 0)
    return { ok: true as const, modeCount: checked.value.length, fieldCount }
  } catch (err) {
    return {
      ok: false as const,
      error: err instanceof Error ? `JSON 语法错误：${err.message}` : 'JSON 语法错误'
    }
  }
})

const toolsJsonStatus = computed(() => {
  try {
    const parsed = JSON.parse(toolsJsonText.value)
    const checked = validateToolsConfig(parsed)
    if (!checked.ok) return { ok: false as const, error: checked.error }
    return { ok: true as const, count: checked.value.length }
  } catch (err) {
    return {
      ok: false as const,
      error: err instanceof Error ? `JSON 语法错误：${err.message}` : 'JSON 语法错误'
    }
  }
})

function cloneSetupSteps(steps?: McpSetupStep[]): McpSetupStep[] {
  return (steps || []).map((s, idx) => ({
    step: s.step || idx + 1,
    title: s.title || '',
    description: s.description || '',
    tip: s.tip || '',
    link_url: s.link_url || '',
    link_label: s.link_label || ''
  }))
}

function cloneModes(modes?: McpModeConfig[]): McpModeConfig[] {
  return (modes || []).map((m) => ({
    id: m.id || '',
    label: m.label || '',
    description: m.description || '',
    recommended: Boolean(m.recommended),
    runtime_type: m.runtime_type === 'managed_bundle' ? 'managed_bundle' : 'remote_http',
    ...(m.runtime_type === 'remote_http'
      ? {
          remote_config: {
            transport: m.remote_config?.transport === 'sse' ? 'sse' : 'http',
            url_template: m.remote_config?.url_template || '',
            headers_template: { ...(m.remote_config?.headers_template || {}) }
          }
        }
      : {}),
    fields: (m.fields || []).map((f) => ({
      key: f.key || '',
      label: f.label || '',
      placeholder: f.placeholder || '',
      help_text: f.help_text || '',
      input_type: f.input_type || (f.secret ? 'password' : 'text'),
      required: Boolean(f.required),
      secret: Boolean(f.secret),
      default: f.default || ''
    }))
  }))
}

function cloneTools(tools?: McpToolSpec[]): McpToolSpec[] {
  return (tools || []).map((t) => ({
    name: t.name || '',
    title: t.title || '',
    description: t.description || '',
    risk_level: t.risk_level || 'L0_READ',
    risk_note: t.risk_note || ''
  }))
}

function resetFromItem() {
  validationError.value = ''
  activeSection.value = 'basic'
  modesEditorView.value = 'visual'
  toolsEditorView.value = 'visual'

  const src = props.item
  if (src) {
    form.slug = src.slug || ''
    form.category_id = src.category_id || props.categories[0]?.id || 0
    form.name = src.name || ''
    form.tagline = src.tagline || ''
    form.description = src.description || ''
    form.icon_key = src.icon_key || ''
    form.icon_url = src.icon_url || ''
    form.source_type = src.source_type || 'donebot'
    form.threshold_level = src.threshold_level || 'L1_FREE'
    form.threshold_label = src.threshold_label || defaultThresholdCopy(form.threshold_level)
    form.runtime_type = src.runtime_type || 'remote_http'
    form.version = src.version || '1.0.0'
    form.min_client_version = src.min_client_version || ''
    form.supports_multi_instance = Boolean(src.supports_multi_instance)
    form.requires_ip_whitelist = Boolean(src.requires_ip_whitelist)
    form.ip_whitelist_hint = src.ip_whitelist_hint || ''
    form.console_url = src.console_url || ''
    form.docs_url = src.docs_url || ''
    form.setup_steps = cloneSetupSteps(src.setup_steps)
    form.modes = cloneModes(src.modes)
    form.tools = cloneTools(src.tools)
    form.tags = [...(src.tags || [])]
    form.recommended_bot_slugs = [...(src.recommended_bot_slugs || [])]
    form.sort_order = src.sort_order ?? 100
    form.status = src.status || 'draft'
  } else {
    const firstEnabled = props.categories.find((c) => c.enabled) || props.categories[0]
    form.slug = ''
    form.category_id = firstEnabled?.id || 0
    form.name = ''
    form.tagline = ''
    form.description = ''
    form.icon_key = ''
    form.icon_url = ''
    form.source_type = 'donebot'
    form.threshold_level = 'L1_FREE'
    form.threshold_label = defaultThresholdCopy('L1_FREE')
    form.runtime_type = 'remote_http'
    form.version = '1.0.0'
    form.min_client_version = ''
    form.supports_multi_instance = false
    form.requires_ip_whitelist = false
    form.ip_whitelist_hint = ''
    form.console_url = ''
    form.docs_url = ''
    form.setup_steps = []
    form.modes = [createRemoteModeTemplate()]
    form.tools = []
    form.tags = []
    form.recommended_bot_slugs = []
    form.sort_order = 100
    form.status = 'draft'
  }

  tagsText.value = form.tags.join(', ')
  recommendedBotsText.value = form.recommended_bot_slugs.join(', ')
  modesJsonText.value = JSON.stringify(form.modes, null, 2)
  toolsJsonText.value = JSON.stringify(form.tools, null, 2)
}

watch(
  () => [props.show, props.item?.id] as const,
  ([open]) => {
    if (open) resetFromItem()
  },
  { immediate: true }
)

function onThresholdChange() {
  const defaults = new Set<string>([
    '',
    defaultThresholdCopy('L1_FREE'),
    defaultThresholdCopy('L2_OAUTH'),
    defaultThresholdCopy('L3_BUSINESS')
  ])
  if (defaults.has(form.threshold_label.trim())) {
    form.threshold_label = defaultThresholdCopy(form.threshold_level as McpThresholdLevel)
  }
}

function switchSection(target: SectionId) {
  validationError.value = ''
  if (activeSection.value === 'modes' && modesEditorView.value === 'json') {
    if (!applyModesJsonToVisual()) return
  }
  if (activeSection.value === 'tools' && toolsEditorView.value === 'json') {
    if (!applyToolsJsonToVisual()) return
  }
  activeSection.value = target
}

// Setup Steps handlers
function addSetupStep() {
  form.setup_steps.push({
    step: form.setup_steps.length + 1,
    title: '',
    description: '',
    tip: '',
    link_url: '',
    link_label: ''
  })
}
function moveStep(idx: number, delta: -1 | 1) {
  const next = idx + delta
  if (next < 0 || next >= form.setup_steps.length) return
  const [moved] = form.setup_steps.splice(idx, 1)
  form.setup_steps.splice(next, 0, moved)
}
function removeStep(idx: number) {
  form.setup_steps.splice(idx, 1)
}

// Modes handlers
function addMode(runtime: McpModeRuntimeType) {
  const tpl = runtime === 'remote_http' ? createRemoteModeTemplate() : createBundleModeTemplate()
  const existingIds = new Set(form.modes.map((m) => m.id))
  if (existingIds.has(tpl.id)) {
    tpl.id = `${tpl.id}-${form.modes.length + 1}`
  }
  if (form.modes.some((m) => m.recommended)) {
    tpl.recommended = false
  }
  form.modes.push(tpl)
}
function moveMode(idx: number, delta: -1 | 1) {
  const next = idx + delta
  if (next < 0 || next >= form.modes.length) return
  const [moved] = form.modes.splice(idx, 1)
  form.modes.splice(next, 0, moved)
}
function removeMode(idx: number) {
  form.modes.splice(idx, 1)
}
function onModeRuntimeChange(mode: McpModeConfig) {
  if (mode.runtime_type === 'remote_http') {
    if (!mode.remote_config) {
      mode.remote_config = { transport: 'http', url_template: '', headers_template: {} }
    }
  } else {
    delete mode.remote_config
  }
}
function addField(mode: McpModeConfig) {
  mode.fields.push({
    key: '',
    label: '',
    placeholder: '',
    help_text: '',
    input_type: 'text',
    required: true,
    secret: false,
    default: ''
  })
}
function moveField(mode: McpModeConfig, idx: number, delta: -1 | 1) {
  const next = idx + delta
  if (next < 0 || next >= mode.fields.length) return
  const [moved] = mode.fields.splice(idx, 1)
  mode.fields.splice(next, 0, moved)
}
function removeField(mode: McpModeConfig, idx: number) {
  mode.fields.splice(idx, 1)
}

function applyModesJsonToVisual(): boolean {
  try {
    const parsed = JSON.parse(modesJsonText.value)
    const checked = validateModesConfig(parsed)
    if (!checked.ok) {
      validationError.value = `modes 配置有误：${checked.error}`
      return false
    }
    form.modes = cloneModes(checked.value)
    validationError.value = ''
    return true
  } catch (err) {
    validationError.value = `modes JSON 语法错误：${err instanceof Error ? err.message : '无法解析'}`
    return false
  }
}

function switchModesView(target: 'visual' | 'json') {
  if (target === modesEditorView.value) return
  if (target === 'json') {
    modesJsonText.value = JSON.stringify(form.modes, null, 2)
    modesEditorView.value = 'json'
    validationError.value = ''
  } else {
    if (!applyModesJsonToVisual()) return
    modesEditorView.value = 'visual'
  }
}

function formatModesJson() {
  try {
    const parsed = JSON.parse(modesJsonText.value)
    modesJsonText.value = JSON.stringify(parsed, null, 2)
    validationError.value = ''
  } catch (err) {
    validationError.value = `无法格式化：${err instanceof Error ? err.message : 'JSON 语法错误'}`
  }
}

// Tools handlers
function addTool() {
  form.tools.push({
    name: '',
    title: '',
    description: '',
    risk_level: 'L0_READ',
    risk_note: ''
  })
}
function moveTool(idx: number, delta: -1 | 1) {
  const next = idx + delta
  if (next < 0 || next >= form.tools.length) return
  const [moved] = form.tools.splice(idx, 1)
  form.tools.splice(next, 0, moved)
}
function removeTool(idx: number) {
  form.tools.splice(idx, 1)
}

function applyToolsJsonToVisual(): boolean {
  try {
    const parsed = JSON.parse(toolsJsonText.value)
    const checked = validateToolsConfig(parsed)
    if (!checked.ok) {
      validationError.value = `tools 配置有误：${checked.error}`
      return false
    }
    form.tools = cloneTools(checked.value)
    validationError.value = ''
    return true
  } catch (err) {
    validationError.value = `tools JSON 语法错误：${err instanceof Error ? err.message : '无法解析'}`
    return false
  }
}

function switchToolsView(target: 'visual' | 'json') {
  if (target === toolsEditorView.value) return
  if (target === 'json') {
    toolsJsonText.value = JSON.stringify(form.tools, null, 2)
    toolsEditorView.value = 'json'
    validationError.value = ''
  } else {
    if (!applyToolsJsonToVisual()) return
    toolsEditorView.value = 'visual'
  }
}

function formatToolsJson() {
  try {
    const parsed = JSON.parse(toolsJsonText.value)
    toolsJsonText.value = JSON.stringify(parsed, null, 2)
    validationError.value = ''
  } catch (err) {
    validationError.value = `无法格式化：${err instanceof Error ? err.message : 'JSON 语法错误'}`
  }
}

function handleSubmit() {
  validationError.value = ''

  if (modesEditorView.value === 'json' && !applyModesJsonToVisual()) {
    activeSection.value = 'modes'
    return
  }
  if (toolsEditorView.value === 'json' && !applyToolsJsonToVisual()) {
    activeSection.value = 'tools'
    return
  }

  if (!form.name.trim()) {
    activeSection.value = 'basic'
    validationError.value = '请填写中文名称'
    return
  }
  if (!form.slug.trim()) {
    activeSection.value = 'basic'
    validationError.value = '请填写唯一标识 Slug'
    return
  }
  if (!form.category_id || form.category_id <= 0) {
    activeSection.value = 'basic'
    validationError.value = '请选择所属分类'
    return
  }
  if (!form.tagline.trim()) {
    activeSection.value = 'basic'
    validationError.value = '请填写一句话简介'
    return
  }

  const cleanedSteps: McpSetupStep[] = []
  for (let i = 0; i < form.setup_steps.length; i++) {
    const s = form.setup_steps[i]
    const title = s.title.trim()
    const desc = s.description.trim()
    if (!title || !desc) {
      activeSection.value = 'steps'
      validationError.value = `第 ${i + 1} 个连接引导步骤需要填写标题和说明`
      return
    }
    const item: McpSetupStep = { step: i + 1, title, description: desc }
    if (s.tip?.trim()) item.tip = s.tip.trim()
    if (s.link_url?.trim()) item.link_url = s.link_url.trim()
    if (s.link_label?.trim()) item.link_label = s.link_label.trim()
    cleanedSteps.push(item)
  }

  const modesChecked = validateModesConfig(form.modes)
  if (!modesChecked.ok) {
    activeSection.value = 'modes'
    validationError.value = `运行模式配置有误：${modesChecked.error}`
    return
  }
  if (!modesChecked.value.length) {
    activeSection.value = 'modes'
    validationError.value = '请至少配置 1 个运行模式'
    return
  }

  const toolsChecked = validateToolsConfig(form.tools)
  if (!toolsChecked.ok) {
    activeSection.value = 'tools'
    validationError.value = `工具清单配置有误：${toolsChecked.error}`
    return
  }

  const payload: SaveMcpMarketItemInput = {
    slug: form.slug.trim(),
    category_id: form.category_id,
    name: form.name.trim(),
    tagline: form.tagline.trim(),
    description: form.description.trim(),
    icon_key: form.icon_key.trim(),
    icon_url: form.icon_url.trim(),
    source_type: form.source_type,
    threshold_level: form.threshold_level,
    threshold_label: form.threshold_label.trim() || defaultThresholdCopy(form.threshold_level),
    runtime_type: form.runtime_type,
    version: form.version.trim() || '1.0.0',
    min_client_version: form.min_client_version.trim(),
    supports_multi_instance: form.supports_multi_instance,
    requires_ip_whitelist: form.requires_ip_whitelist,
    ip_whitelist_hint: form.requires_ip_whitelist ? form.ip_whitelist_hint.trim() : '',
    console_url: form.console_url.trim(),
    docs_url: form.docs_url.trim(),
    setup_steps: cleanedSteps,
    modes: modesChecked.value,
    tools: toolsChecked.value,
    tags: splitCommaList(tagsText.value),
    recommended_bot_slugs: splitCommaList(recommendedBotsText.value),
    sort_order: Number.isFinite(Number(form.sort_order)) ? Number(form.sort_order) : 100,
    status: form.status
  }

  emit('submit', payload)
}
</script>
