/**
 * Client & shared view localization for Daybreak for DSH (`zh` / `en`).
 *
 * Follows DSH's active locale via optional `@deepseek-ai/dsh-client-locale`
 * (`ctx.inject(['locale'], ...)`) and falls back safely in headless Node / SSR
 * so non-DOM tests keep deterministic Chinese output.
 */
import { useEffect, useState } from 'react'

export type AppLocale = 'zh' | 'en'

const zhDict = {
  // Brand & metadata
  'brand.name': 'Daybreak for DSH',
  'brand.reverie': 'REVERIE',
  'brand.reverieMemory': 'REVERIE 记忆板',
  'brand.reverieLongTerm': 'REVERIE 长期记忆',
  'brand.byline': 'Built by Cerberus0x',
  'brand.summary': 'Daybreak for DSH · 交互卡片、伴生状态浮窗与 REVERIE 长期记忆设置 · Built by Cerberus0x',

  // Scope labels
  'scope.session': '仅本对话',
  'scope.project': '项目共用',
  'scope.global': 'REVERIE 记忆板',
  'scope.sharedFallback': '全部共用',

  // Floating panel: dock & sentinel
  'panel.dock.left': '已停靠在左侧边缘',
  'panel.dock.right': '已停靠在右侧边缘',
  'panel.dock.bottom': '已停靠在底部边缘',
  'panel.dock.float': '已切换为自由悬停',
  'panel.sentinel.items': '{count}项',

  // Floating panel: binding & write errors
  'panel.err.bindingChanged': '刚才在别处切换过保存位置，已为你同步刷新',
  'panel.err.memoryDisabled': 'REVERIE 记忆系统独立开关已关闭，请先在设置里开启',
  'panel.err.noWorkspace': '当前对话尚未打开项目文件夹，暂不能切换为「项目共用」',
  'panel.err.subagentForbidden': '后台运行的小助手不能修改共用记录',
  'panel.err.presetNotAllowed': '当前助手角色未在允许名单中，可在设置里调整授权',
  'panel.err.alreadySettled': '这个倒计时已在其他对话中结算过了',
  'panel.err.externalMemoryOwned': 'REVERIE 记忆板由长期记忆引擎自动维护，保持只读查看',
  'panel.err.globalReadOnly': '当前为只读模式，如需修改请先开启「允许这条对话修改」',
  'panel.err.workspaceDeleted': '关联的项目文件夹已移除，暂无法继续写入',
  'panel.err.turnUnverified': '本轮对话期间曾切换过位置，下一轮起生效',
  'panel.err.scopeReadOnly': '当前为只读查看模式，暂不能修改',
  'panel.err.generic': '操作未能完成，请再试一次',
  'panel.err.switchNetwork': '切换未能完成，请确认 DSH 仍在正常运行',
  'panel.err.consolidateFailed': '记忆整理暂未完成，请稍后再试',
  'panel.err.consolidatePartial': 'REVERIE 记忆部分整理完成，仍有对话笔记未能成功归档，请稍后重试',
  'panel.err.serviceUnavailable': '暂时无法连接服务，请确认 DSH 正在运行',

  // Floating panel: warnings, toasts, live announcements
  'panel.warn.renderTitle': '卡片暂时无法显示',
  'panel.warn.renderDesc': '请尝试刷新或切换其他保存位置，已记录的内容不会丢失',
  'panel.warn.syncTitle': '暂时无法同步状态',
  'panel.warn.syncDesc': '请稍后再试，或确认 DSH 处于正常运行状态',
  'panel.loading': '正在同步状态面板…',
  'panel.toast.updated': '面板状态已更新',
  'panel.toast.settled': '已结算：{label}',
  'panel.toast.settleFailed': '结算未能完成，请再试一次',
  'panel.toast.consolidated': '已完成一轮 REVERIE 记忆整理',
  'panel.toast.memoryBusy': '另一处整理正在进行中，请稍后再试',
  'panel.toast.memoryBackoff': '上次整理遇到异常正在冷却，请稍后再试',
  'panel.toast.memoryCooldown': '近期刚整理过，新记忆已暂存待整理，将在后续对话更新或你稍后手动整理时汇总',
  'panel.toast.memoryUpToDate': '暂无需要整理的新变化',
  'panel.toast.openSettingsFallback': '请在左侧「插件 → 已安装」中找到 Daybreak for DSH 打开设置',
  'panel.live.switched': '已切换到 {label}',

  // Floating panel: header & workspace
  'panel.workspace.none': '未打开项目文件夹',
  'panel.header.count': '{count} 项',
  'panel.header.dragTitle': '按住拖动可调整位置；拖到左、右、底边自动贴边，拖到中间自由悬停',
  'panel.header.dragAria': '拖动浮窗：拖到左、右、底边自动贴边，支持方向键微调',
  'panel.header.scopeTitle': '切换当前查看的面板视图（不影响后台双板同步更新）',
  'panel.header.syncTitle': '已同步 {revision} 次',
  'panel.header.switching': '切换中…',
  'panel.header.collapseTitle': '收起到边缘',

  // Floating panel: scope menu
  'panel.menu.heading': '切换当前查看的视图（双工作板自动同步）',
  'panel.menu.sessionTitle': '仅本对话',
  'panel.menu.sessionSub': '当前对话的实时步骤与进度（项目内会与项目板同步更新）',
  'panel.menu.projectTitle': '项目共用 · {name}',
  'panel.menu.projectSubReady': '同工作区所有对话共用（与当前对话自动同步更新）',
  'panel.menu.projectSubNoWs': '请先为当前对话打开项目文件夹',
  'panel.menu.globalTitleExternal': 'REVERIE 记忆板',
  'panel.menu.globalTitleBuiltin': '全部共用 · REVERIE 记忆板',
  'panel.menu.globalSubDisabled': 'REVERIE 独立开关已关闭，可在设置页开启',
  'panel.menu.globalSubExternal': '跨对话自动沉淀记忆（仅切视图，后台照常更新工作板）',
  'panel.menu.globalSubBuiltin': '所有对话共用的长期记录（默认只读查看，不影响工作板同步）',
  'panel.menu.consolidating': '正在整理…',
  'panel.menu.consolidateBtn': '立即整理 REVERIE 记忆',
  'panel.menu.consolidateHint': '即使浮窗停在其他位置，REVERIE 也会在后台跨项目自动沉淀并注入记忆；此处仅供翻看成果与手动整理。',
  'panel.menu.revokeWriteBtn': '恢复为只读查看',
  'panel.menu.grantWriteBtn': '允许这条对话修改',
  'panel.menu.grantedHint': '现在可以让主助手帮你更新；切换到其他位置后会自动收回修改权限',
  'panel.menu.readOnlyHint': '默认只读查看，避免临时闲聊意外改乱长期记录',
  'panel.menu.openSettings': '打开 Daybreak 设置与使用指南',

  // Floating panel: collapsed edge launcher
  'panel.launcher.title': 'Daybreak 伴生面板 · 点击展开，按住拖动可贴靠左/右/底边或自由悬停',
  'panel.launcher.aria': 'Daybreak for DSH 伴生状态浮窗：点击展开，拖动可贴边或悬停',

  // Inline reply cards & streaming tail
  'tail.skeletonView': '正在生成交互界面…',
  'tail.skeletonCard': '正在生成交互卡片…',
  'tail.programTooLarge': '卡片内容过长（已超出 {max} 字符限制），暂不渲染以避免页面卡顿',
  'tail.streamingPill': '正在绘制交互卡片…',
  'tail.unreferencedHint': '卡片区块 {name} 未被展示区引用，显示时会自动跳过',
  'tail.copied': '已复制到剪贴板',
  'tail.copyFailed': '复制未能成功，请手动选择复制',
  'tail.sending': '正在发送给助手…',
  'tail.sent': '已发送给助手',
  'tail.sendCopiedFallback': '未能直接发出，内容已为你复制到剪贴板',
  'tail.sendFailed': '暂时无法发出，请稍后再试',
  'tail.fixing': '正在请助手重新排版…',
  'tail.fixSent': '已请助手重新排版，请稍候',
  'tail.fixFailed': '暂时未能发出修正请求，请稍后再试',

  // Layout lint notice
  'lint.rule.stateDefault': '默认状态写法',
  'lint.rule.flexWidth': '排版比例',
  'lint.rule.background': '背景样式',
  'lint.rule.chart': '图表样式',
  'lint.rule.fieldName': '数据字段名',
  'lint.rule.formula': '公式排版',
  'lint.rule.unreferenced': '未引用内容',
  'lint.rule.structure': '卡片结构',
  'lint.rule.suggestion': '排版建议',
  'lint.notice.title': '卡片排版有 {count} 处可调整',
  'lint.notice.fixBtn': '请助手自动修正',

  // Companion panel OpenUI program projection (src/view.js)
  'view.progress.correct': '正确 {count}',
  'view.set.tabDefault': '清单',
  'view.set.tabGallery': '图鉴 {count}',
  'view.set.tabChecklist': '清单 {count}',
  'view.set.counterItems': '{count} 项',
  'view.set.counterDone': '已完成 {done} / {total}',
  'view.set.counterAllDone': '全部完成 · {total}',
  'view.set.counterPieces': '{count} 件',
  'view.set.empty': '暂无',
  'view.live.progressLabel': '当前任务进度',
  'view.live.tasksLabel': '实时任务清单',
  'view.live.goalLabel': '当前目标',
  'view.prevPhase.summary': '上一阶段已完成 · {title}{ratio}',
  'view.prevPhase.expand': '展开 ▾',
  'view.prevPhase.collapse': '收起 ▴',
  'view.prevPhase.completedFallback': '上一阶段已全部完成{ratio}',
  'view.deadline.expiredReadOnly': '已归零 · 只读',
  'view.deadline.expiredReadOnlyHint': '当前为只读模式；如需结算，请点顶栏胶囊开启「允许这条对话修改」',
  'view.deadline.expired': '已归零',
  'view.deadline.settleBtn': '结算：{label}',
  'view.deadline.settleMsg': '「{label}」倒计时已归零，请结算结果并更新记录。',
  'view.deadline.until': '到 {time}',
  'view.series.empty': '暂无走势数据',
  'view.series.onePoint': '再记 1 次即可绘制走势',
  'view.tab.overview': '概览',
  'view.tab.series': '走势',
  'view.empty.title': '尚无记录',
  'view.empty.subtitle': '对话中产生进度、待办或重点备忘后，会自动同步到这里',
  'view.empty.inferSubtitle': '对话产生第一条进度或待办后，这里会立刻更新',
  'view.infer.subtitleFallback': '重要状态会同步显示在这里',
  'view.infer.recentMatches': '近 {count} 局',
  'view.infer.matchRecord': '战绩记录',
  'view.infer.examTitle': '备考进度',
  'view.infer.matchTitle': '对局战绩',
  'view.infer.progressTitle': '进度',
  'view.infer.bondSuffix': '{name} · 羁绊',
  'view.infer.relationTitle': '关系状态',
  'view.infer.achievementTitle': '成就图鉴',
  'view.infer.taskTitle': '任务清单',
  'view.infer.overviewTitle': '状态速览',
  'view.infer.progressCorrectSub': '{label} · 正确 {count}',
  'view.infer.setSub': '{label} · {count} 件',

  // Settings page: tones, covers, badges, types, operations, errors
  'settings.tone.auto': '跟随内容自动配色',
  'settings.tone.neutral': '默认蓝',
  'settings.tone.emerald': '清翠绿',
  'settings.tone.amber': '暖琥珀',
  'settings.tone.pink': '柔和粉',
  'settings.tone.purple': '丁香紫',

  'settings.cover.none': '无背景',
  'settings.cover.night': '夜色',
  'settings.cover.grid': '网格',
  'settings.cover.dusk': '暮光',
  'settings.cover.aurora': '极光',

  'settings.scopeBadge.global': '共用',
  'settings.scopeBadge.project': '项目',
  'settings.scopeBadge.session': '对话',
  'settings.scopeBadge.other': '其他',

  'settings.ledger.projectFallback': '项目共用记录',
  'settings.ledger.sessionTitle': '对话记录 #{id}',
  'settings.ledger.sessionDefaultId': '默认',
  'settings.sessionTag': '对话 #{id}',
  'settings.sessionTagFallbackId': '当前',

  'settings.type.number': '数值',
  'settings.type.text': '文字',
  'settings.type.set': '清单',
  'settings.type.record': '统计',
  'settings.type.progress': '进度',
  'settings.type.series': '走势',
  'settings.type.deadline': '倒计时',
  'settings.type.default': '记录',

  'settings.val.none': '暂无',
  'settings.val.empty': '空',
  'settings.val.setPreview': '{count} 项：{items}',
  'settings.val.setEllipsis': '、',
  'settings.val.progressPreview': '{current} / {total}（完成/正确 {correct}）',
  'settings.val.seriesPreview': '近 {count} 次，最新 {latest}',

  'settings.op.set': '更新',
  'settings.op.inc': '调整数值',
  'settings.op.add': '新增一项',
  'settings.op.removeItem': '移除一项',
  'settings.op.incField': '更新统计',
  'settings.op.advance': '更新进度',
  'settings.op.append': '记录走势',
  'settings.op.remove': '删除',
  'settings.op.settle': '已结算',
  'settings.op.import': '复制过来',
  'settings.op.default': '改动',

  'settings.err.revisionConflict': '刚才有别处改动过记录，点一下刷新后再试即可',
  'settings.err.network': '暂时未能连接服务，请确认 DSH 正在正常运行',
  'settings.err.mempipeBusy': 'REVERIE 整理服务暂时忙碌，请稍后再试',
  'settings.err.originRejected': '当前页面来源校验未通过，请刷新页面后重试',
  'settings.err.generic': '操作未能完成，请稍后再试',
  'settings.err.loadFailed': '加载失败',
  'settings.err.saveFailed': '保存失败',
  'settings.err.consolidateFailed': '整理没有完成',
  'settings.err.providerUnavailable': '当前没有可用的记忆整理模型，请先在 DSH 中启用模型或改用自定义接口',
  'settings.err.quotaExceeded': '当前选用的记忆模型额度不足，请换一个可用模型后再试',
  'settings.err.authFailed': '当前选用的记忆模型授权异常，请检查配置或换一个模型',
  'settings.err.modelRejected': '当前选用的记忆模型暂不兼容，请在设置里换一个模型后再试',
  'settings.err.invalidCustomEndpoint': '自定义记忆接口地址无效或未填写（仅支持 http/https 且不可包含账号密码）',
  'settings.err.pythonMissing': '未检测到可用的 Python 3 运行环境，暂无法执行 REVERIE 记忆整理',
  'settings.err.keyReadError': '无法读取自定义接口密钥，请检查本机权限或重新保存',
  'settings.err.updateFailed': '更新失败',
  'settings.err.copyFailed': '复制失败',
  'settings.err.switchFailed': '切换失败',
  'settings.err.clearFailed': '清空失败',
  'settings.savedDefault': '设置已保存',

  // Settings page: Hero & Pillars
  'settings.hero.tagline': '把无味的 Markdown 长文本变成活的交互卡片，并在屏幕边缘为你留住实时进度与跨对话记忆。',
  'settings.hero.p1Title': '让 Markdown 变活',
  'settings.hero.p1Desc': '复杂方案对比、计算、图表与流程直接画成可点选的原生交互卡片，支持流式绘制与数学公式自动排版。',
  'settings.hero.p2Title': '边缘伴生状态浮窗',
  'settings.hero.p2Desc': '按对话或项目实时同步进度、待办与倒计时；支持左、右、底三边磁吸停靠、自由悬停与浅色/深色自动随动。',
  'settings.hero.p3Title': 'REVERIE 长期记忆系统',
  'settings.hero.p3Desc': '独立开关控制，跨所有项目与对话静默提炼偏好与项目约定，每轮自动融入上下文，支持直连 DSH 已注册模型或自备接口。',

  // Settings page: Built-in guide
  'settings.guide.title': '使用指南：随时切换、记忆运作与浮窗手势',
  'settings.guide.desc': '一分钟了解保存位置切换规则、REVERIE 记忆机制与浮窗手势。',
  'settings.guide.collapse': '收起指南 ▴',
  'settings.guide.expand': '展开指南 ▾',
  'settings.guide.s1Title': '随时切换保存位置（不会锁死）',
  'settings.guide.s1Item1': '下方「新对话默认存到哪里」只是新开对话时的起始位置；聊天过程中随时点浮窗左上角的胶囊按钮，就能在「仅本对话」「项目共用」「REVERIE 记忆板」之间自由切换。',
  'settings.guide.s1Item2': '切到「项目共用」后，主助手可读写该项目进展（后台小助手 / 子代理不会乱改）；切到「REVERIE 记忆板」默认只读查看，保护长期记忆不被临时闲聊改乱。',
  'settings.guide.s1Item3': '即使在助手回复中途切换位置，老一轮内容也不会误写到新面板。',
  'settings.guide.s2Title': 'REVERIE 记忆如何运作',
  'settings.guide.s2Item1': '只要打开下方的 REVERIE 独立开关，不管当前浮窗停留在「仅本对话」还是「项目共用」，REVERIE 都会跨所有项目和对话在后台自动沉淀记忆，并在每轮对话自动融入上下文。',
  'settings.guide.s2Item2': '把浮窗切换到「REVERIE 记忆板」，只是为了随时翻看已整理的成果，或在需要时手动点一次「立即整理一次」。',
  'settings.guide.s3Title': '浮窗操作手势',
  'settings.guide.s3Item1': '展开与收起：点击屏幕边缘入口即可展开浮窗，点右上角「−」收起。',
  'settings.guide.s3Item2': '磁吸与悬停：按住浮窗顶部拖到屏幕左、右或底边会自动磁吸停靠；拖到画面中间松手即可自由悬停。',
  'settings.guide.s3Item3': '方向键微调：选中顶部拖拽手柄后，直接按键盘方向键微调位置。',

  // Inline reply card error boundary
  'card.error.title': '这张卡片暂时无法显示',
  'card.error.desc': '内容本身没有丢失，你可以让助手换一种方式整理',
  'card.error.retryBtn': '重试显示',
  'card.error.askFixBtn': '让助手重新整理',

  // Settings page: Default scope & proactive cards
  'settings.defaultScope.title': '新对话默认存到哪里',
  'settings.defaultScope.desc': '仅决定以后新开对话时的起始位置，不影响历史对话；聊天过程中随时可在浮窗左上角胶囊按钮自由切换。',
  'settings.defaultScope.sessionTitle': '仅本对话（默认）',
  'settings.defaultScope.sessionClean': '仅本对话',
  'settings.defaultScope.sessionDesc': '每条对话各自记自己的进度与待办，互不干扰',
  'settings.defaultScope.projectTitle': '项目共用',
  'settings.defaultScope.projectClean': '项目共用',
  'settings.defaultScope.projectDesc': '同一个项目文件夹下新开的对话共用同一份记录；尚未打开文件夹时会自动存到「仅本对话」',
  'settings.defaultScope.savedNotice': '以后新开的对话将默认起始于「{title}」',
  'settings.proactive.onNotice': '已开启主动绘制交互卡片与同步进度',
  'settings.proactive.offNotice': '已关闭主动绘制（仍可随时让助手手动绘制或记录）',
  'settings.proactive.title': '主动将复杂回答画成交互卡片，并自动同步进度与待办',
  'settings.proactive.desc': '开启后，遇到多方案对比、计算推演、步骤拆解或表格数据时，助手会直接画成可点选的交互卡片，并在边缘浮窗里实时同步进度（项目内自动双板同更）',
  'settings.autoSyncTasks.title': '自动同步 DSH 多智能体任务板与阶段目标',
  'settings.autoSyncTasks.desc': '开启后，无需额外对话开销，后台直接将任务板与阶段目标实时同步到「仅本对话」和「项目共用」',
  'settings.autoSyncTasks.onNotice': '已开启任务板与阶段目标实时同步',
  'settings.autoSyncTasks.offNotice': '已暂停任务板与阶段目标自动同步',
  'settings.density.title': '交互卡片出现频率',
  'settings.density.desc': '控制助手在什么情况下把回答画成交互卡片',
  'settings.density.richTitle': '丰富呈现',
  'settings.density.richDesc': '需要对比、图表和表单时，尽可能用交互卡片展示',
  'settings.density.balancedTitle': '均衡（默认）',
  'settings.density.balancedDesc': '对比、表格、计算和流程用卡片，日常问答保持清爽文字',
  'settings.density.minimalTitle': '精简克制',
  'settings.density.minimalDesc': '只在你明确需要交互、图表或复杂对比时才生成卡片',
  'settings.density.savedNotice': '交互卡片频率已切换为「{label}」',
  'settings.diagnostics.title': '显示卡片排版诊断提示',
  'settings.diagnostics.desc': '默认隐藏，仅在排查卡片排版问题时开启',
  'settings.diagnostics.onNotice': '已开启卡片排版诊断提示',
  'settings.diagnostics.offNotice': '已隐藏卡片排版诊断提示',

  // Settings page: REVERIE memory settings
  'settings.memory.title': 'REVERIE 长期记忆系统',
  'settings.memory.emptyStats': 'REVERIE 已开启 · 还没有沉淀下对话笔记',
  'settings.memory.readyStats': 'REVERIE 已就绪：已沉淀 {rollouts} 份对话笔记 · 记忆摘要 {chars} 字{updated}',
  'settings.memory.warnQuota': '当前选用的整理模型额度不足，近期对话暂未归档，建议在下方换一个可用模型',
  'settings.memory.warnAuth': '当前选用的整理模型授权未通过，请在下方检查或换一个可用模型',
  'settings.memory.warnInvalidRequest': '当前选用的整理模型暂不兼容，建议在下方换一个可用模型',
  'settings.memory.warnProvider': '当前没有可用的记忆整理模型，请在下方选择一个可用模型',
  'settings.memory.warnFailedCount': '近期有 {count} 次记忆整理未能完成，请检查下方所选模型后重试',
  'settings.memory.warnFailedGeneric': '近期记忆整理未能完成，请检查下方所选模型后重试',
  'settings.memory.updatedSuffix': ' · 最近整理 {time}',
  'settings.memory.readyDesc': '开启后，REVERIE 会在后台跨所有项目与对话静默提炼你的偏好和项目约定，并自动融入每轮上下文；关闭不影响「仅本对话」和「项目共用」。',
  'settings.memory.consolidating': '整理中…',
  'settings.memory.consolidateBtn': '立即整理一次',
  'settings.memory.consolidatedNotice': '已完成一轮 REVERIE 记忆整理',
  'settings.memory.consolidateBusy': '另一处整理正在进行中，请稍后再试',
  'settings.memory.consolidateBackoff': '上次整理遇到异常正在冷却，请稍后再试',
  'settings.memory.consolidateCooldown': '近期刚整理过，新记忆已暂存待整理，将在后续对话更新或你稍后手动整理时汇总',
  'settings.memory.consolidateUpToDate': '暂无需要整理的新变化',
  'settings.memory.consolidatePartial': 'REVERIE 记忆部分整理完成，仍有对话笔记未能成功归档，请稍后重试',
  'settings.memory.enableNoticeOn': '已开启 REVERIE 长期记忆系统',
  'settings.memory.enableNoticeOff': '已关闭 REVERIE 长期记忆系统（仅本对话和项目共用不受影响）',
  'settings.memory.enableTitle': '启用 REVERIE 记忆系统（独立开关）',
  'settings.memory.connectedSuffix': ' · 已连接',
  'settings.memory.enableDesc': '开启后无论浮窗停留在哪个位置，REVERIE 都会跨所有项目自动沉淀并注入记忆；关闭后暂停记忆写入与注入，浮窗也无法切入 REVERIE 记忆板',
  'settings.memory.toolsOnNotice': '已允许助手按需翻查 REVERIE 历史笔记',
  'settings.memory.toolsOffNotice': '已关闭按需翻查（仍会保留基础记忆摘要注入）',
  'settings.memory.toolsTitle': '允许助手按需翻查 REVERIE 历史笔记',
  'settings.memory.toolsDesc': '开启后，助手在需要核对过往细节时可主动搜索已沉淀的对话笔记（总开关关闭时会一并停用）',
  'settings.memory.modelHeading': '为 REVERIE 选择记忆整理模型',
  'settings.memory.modeDsh': '使用 DSH 已注册模型（免填密钥）',
  'settings.memory.modeCustom': '使用自定义接口地址与密钥',
  'settings.memory.modeDshNotice': '已切换为使用 DSH 已注册模型',
  'settings.memory.modeCustomNotice': '已切换为使用自定义记忆接口',
  'settings.memory.extractLabel': '提炼单次对话笔记（建议轻量模型）',
  'settings.memory.consolidateLabel': '合并 REVERIE 总记忆（建议主力模型）',
  'settings.memory.autoModel': '自动选用当前可用模型',
  'settings.memory.extractSaved': '已更新单次对话提炼模型',
  'settings.memory.consolidateSaved': '已更新 REVERIE 总记忆合并模型',
  'settings.memory.customUrlLabel': '接口地址（支持 OpenAI 兼容格式）',
  'settings.memory.customUrlPlaceholder': '例如：https://api.example.com/v1（留空则自动读取本机默认配置）',
  'settings.memory.customExtractLabel': '提炼模型名称',
  'settings.memory.customExtractPlaceholder': '例如：gpt-6-sol',
  'settings.memory.customConsolidateLabel': '合并模型名称',
  'settings.memory.customConsolidatePlaceholder': '例如：gpt-6.2-sol',
  'settings.memory.customKeyLabel': '专用接口密钥（仅存于本机私密目录，不记入日志）',
  'settings.memory.customKeySavedPlaceholder': '已安全保存本机密钥，留空则保持不变',
  'settings.memory.customKeyEmptyPlaceholder': '留空则自动读取本机默认配置',
  'settings.memory.saveCustomBtn': '保存模型配置',
  'settings.memory.customSavedNotice': 'REVERIE 自定义接口配置已保存',

  // Settings page: Shared permissions & appearance
  'settings.shared.title': '共用记录权限与外观定制',
  'settings.shared.desc': '内置共用记录默认仅可查看；在浮窗内点亮「允许这条对话修改」后，主助手即可写入，切走后会自动恢复只读。（REVERIE 记忆板由引擎自动维护，保持只读展示。）',
  'settings.shared.lockUpdated': '共用浮窗外观锁定设置已更新',
  'settings.shared.lockTitle': '锁定共用浮窗的标题、配色与封面',
  'settings.shared.lockDesc': '开启后，共用浮窗的标题、配色、顶部背景与快捷按钮只由你亲自调整，助手不会更改',
  'settings.shared.whitelistUpdated': '助手角色授权名单设置已更新',
  'settings.shared.whitelistSaved': '已更新允许修改共用记录的助手名单',
  'settings.shared.whitelistAdded': '已添加助手角色：{id}',
  'settings.shared.whitelistTitle': '仅允许指定助手角色修改共用记录',
  'settings.shared.whitelistDesc': '开启后，只有在下方名单中选中的助手角色，并在你开启修改授权时，才能更新共用记录',
  'settings.shared.whitelistEmpty': '目前名单为空，请点击上方角色或输入名称添加一个允许修改的助手角色',
  'settings.shared.whitelistPlaceholder': '输入助手角色名称',
  'settings.shared.whitelistAddBtn': '添加',
  'settings.shared.metaClose': '收起外观定制 ▴',
  'settings.shared.metaOpen': '自定义共用浮窗的外观… ▾',
  'settings.shared.metaTitleLabel': '主标题',
  'settings.shared.metaTitlePlaceholder': '例如：个人目标与长期清单',
  'settings.shared.metaSubtitleLabel': '副标题',
  'settings.shared.metaSubtitlePlaceholder': '例如：跨项目长期同步',
  'settings.shared.metaBadgeLabel': '右上角小标签',
  'settings.shared.metaBadgePlaceholder': '例如：长期',
  'settings.shared.metaToneLabel': '主题配色',
  'settings.shared.metaCoverLabel': '顶部背景样式（选用内置主题或粘贴图片地址）',
  'settings.shared.metaCoverPlaceholder': '也可以粘贴自定义图片链接（留空则不显示背景图）',
  'settings.shared.metaActionLabel': '底部快捷按钮文字（点一下直接发送给助手）',
  'settings.shared.metaActionPlaceholder': '例如：帮我总结本周进展（留空则不显示按钮）',
  'settings.shared.metaSaveBtn': '保存外观设置',
  'settings.shared.metaSavedNotice': '共用浮窗的外观已保存',

  // Settings page: Saved records browser
  'settings.browser.title': '浏览与整理已保存的记录',
  'settings.browser.desc': '查看各个对话、项目及 REVERIE 记忆板中的条目，也可将勾选的内容复制到项目共用或其他位置（同名内容默认保留原样）。',
  'settings.browser.showEmpty': '显示空白对话',
  'settings.browser.refresh': '刷新',
  'settings.browser.loading': '正在读取保存的记录…',
  'settings.browser.itemCount': '共 {count} 项',
  'settings.browser.emptyItemCount': '暂无内容',
  'settings.browser.sessionCount': ' · {count} 个对话正在使用',
  'settings.browser.detailItemCount': '共 {count} 项内容',
  'settings.browser.detailEmpty': '还没有内容',
  'settings.browser.clearConfirm': '确定清空这里的全部内容吗？（历史改动记录会保留）',
  'settings.browser.clearConfirmBtn': '确认清空',
  'settings.browser.cancelBtn': '取消',
  'settings.browser.clearBtn': '清空当前记录',
  'settings.browser.clearedNotice': '已清空这里的记录（共清理 {count} 项）',
  'settings.browser.noAssets': '这里暂时还没有记过内容',
  'settings.browser.copyPrompt': '将勾选的条目复制到：',
  'settings.browser.copySkip': '遇到同名条目：保留原有内容',
  'settings.browser.copyOverwrite': '遇到同名条目：替换为新内容',
  'settings.browser.copyBtn': '复制 ({count})',
  'settings.browser.copySelectErr': '请先勾选至少一条要复制的记录',
  'settings.browser.copySameErr': '不能复制到自己这里，请换一个目标位置',
  'settings.browser.copiedNotice': '已成功复制 {count} 项',
  'settings.browser.copiedSkippedNotice': '已复制 {imported} 项（另跳过 {skipped} 项同名内容）',
  'settings.browser.auditTitle': '最近改动',
  'settings.browser.auditRemoved': '已移除',
  'settings.browser.auditEmpty': '最近没有改动记录',

  // Settings page: Bound shared sessions
  'settings.bindings.title': '已关联共用记录的对话',
  'settings.bindings.desc': '可将某条对话恢复为「仅本对话」单独记录；原项目或共用区域里已有的内容不会被删除。',
  'settings.bindings.writableBadge': '可修改共用',
  'settings.bindings.unbindBtn': '恢复为仅本对话',
  'settings.bindings.unboundNotice': '已把「{tag}」改回单独记录，原来的共用数据还在',
} as const

export type I18nKey = keyof typeof zhDict

const enDict: Record<I18nKey, string> = {
  // Brand & metadata
  'brand.name': 'Daybreak for DSH',
  'brand.reverie': 'REVERIE',
  'brand.reverieMemory': 'REVERIE Memory Board',
  'brand.reverieLongTerm': 'REVERIE Memory',
  'brand.byline': 'Built by Cerberus0x',
  'brand.summary': 'Daybreak for DSH · Interactive cards, edge status panel, and REVERIE memory settings · Built by Cerberus0x',

  // Scope labels
  'scope.session': 'This Chat',
  'scope.project': 'Project Shared',
  'scope.global': 'REVERIE Memory Board',
  'scope.sharedFallback': 'Shared Across Chats',

  // Floating panel: dock & sentinel
  'panel.dock.left': 'Docked to left edge',
  'panel.dock.right': 'Docked to right edge',
  'panel.dock.bottom': 'Docked to bottom edge',
  'panel.dock.float': 'Floating freely',
  'panel.sentinel.items': '{count}',

  // Floating panel: binding & write errors
  'panel.err.bindingChanged': 'Destination changed elsewhere — panel refreshed',
  'panel.err.memoryDisabled': 'REVERIE is turned off. Enable it in Settings first.',
  'panel.err.noWorkspace': 'Open a project folder in this chat before switching to Project Shared.',
  'panel.err.subagentForbidden': 'Background subagents cannot modify shared records.',
  'panel.err.presetNotAllowed': 'This assistant profile is not on the allowlist. Adjust it in Settings.',
  'panel.err.alreadySettled': 'This countdown was already settled in another conversation.',
  'panel.err.externalMemoryOwned': 'The REVERIE Memory Board is updated automatically and stays read-only.',
  'panel.err.globalReadOnly': 'Read-only right now. Enable "Allow This Chat to Edit" to make changes.',
  'panel.err.workspaceDeleted': 'The linked project folder was removed and can no longer be updated.',
  'panel.err.turnUnverified': 'You switched destinations mid-turn; changes apply starting next turn.',
  'panel.err.scopeReadOnly': 'Read-only view right now.',
  'panel.err.generic': 'Could not complete that action. Please try again.',
  'panel.err.switchNetwork': 'Could not switch destinations. Make sure DSH is running.',
  'panel.err.consolidateFailed': 'Could not finish organizing memories. Please try again shortly.',
  'panel.err.consolidatePartial': 'REVERIE finished partially — some chat notes could not be organized. Please try again shortly.',
  'panel.err.serviceUnavailable': 'Unable to reach the service. Make sure DSH is running.',

  // Floating panel: warnings, toasts, live announcements
  'panel.warn.renderTitle': 'Unable to display cards',
  'panel.warn.renderDesc': 'Try refreshing or switching destinations — your saved records are safe.',
  'panel.warn.syncTitle': 'Unable to sync status',
  'panel.warn.syncDesc': 'Please try again in a moment, or check that DSH is running.',
  'panel.loading': 'Syncing status panel…',
  'panel.toast.updated': 'Panel updated',
  'panel.toast.settled': 'Settled: {label}',
  'panel.toast.settleFailed': 'Could not settle that item. Please try again.',
  'panel.toast.consolidated': 'REVERIE finished organizing memories',
  'panel.toast.memoryBusy': 'Another REVERIE organization run is in progress. Please try again shortly.',
  'panel.toast.memoryBackoff': 'A recent organization run is cooling down after an error. Please try again shortly.',
  'panel.toast.memoryCooldown': 'Organized recently — new memories remain pending and will be consolidated on a later chat update or when you retry.',
  'panel.toast.memoryUpToDate': 'No new changes to organize right now',
  'panel.toast.openSettingsFallback': 'Open Settings via Plugins → Installed → Daybreak for DSH in the sidebar.',
  'panel.live.switched': 'Switched to {label}',

  // Floating panel: header & workspace
  'panel.workspace.none': 'No project folder open',
  'panel.header.count': '{count} items',
  'panel.header.dragTitle': 'Drag to move — snap to left, right, or bottom edge, or drop in the middle to float',
  'panel.header.dragAria': 'Drag panel to snap along left, right, or bottom edge; arrow keys nudge position',
  'panel.header.scopeTitle': 'Switch panel view (both chat and project boards stay in sync)',
  'panel.header.syncTitle': 'Synced {revision} times',
  'panel.header.switching': 'Switching…',
  'panel.header.collapseTitle': 'Collapse to edge',

  // Floating panel: scope menu
  'panel.menu.heading': 'Switch view (chat & project boards auto-sync)',
  'panel.menu.sessionTitle': 'This Chat',
  'panel.menu.sessionSub': 'Live steps and progress for this chat (auto-synced with Project Shared)',
  'panel.menu.projectTitle': 'Project Shared · {name}',
  'panel.menu.projectSubReady': 'Shared across chats in this project folder (auto-synced live)',
  'panel.menu.projectSubNoWs': 'Open a project folder in this chat first',
  'panel.menu.globalTitleExternal': 'REVERIE Memory Board',
  'panel.menu.globalTitleBuiltin': 'Shared · REVERIE Memory Board',
  'panel.menu.globalSubDisabled': 'REVERIE is turned off — enable it in Settings',
  'panel.menu.globalSubExternal': 'Auto-curated across all chats (view only — boards keep updating)',
  'panel.menu.globalSubBuiltin': 'Long-term records shared across all chats (read-only by default; boards keep updating)',
  'panel.menu.consolidating': 'Organizing…',
  'panel.menu.consolidateBtn': 'Organize REVERIE Memories Now',
  'panel.menu.consolidateHint': 'REVERIE captures and recalls memories across projects even while you stay on other tabs. Open this view anytime to browse or organize manually.',
  'panel.menu.revokeWriteBtn': 'Return to Read-Only',
  'panel.menu.grantWriteBtn': 'Allow This Chat to Edit',
  'panel.menu.grantedHint': 'Your main assistant can update this board; switching away restores read-only mode.',
  'panel.menu.readOnlyHint': 'Read-only by default so casual chats never overwrite long-term records.',
  'panel.menu.openSettings': 'Open Daybreak Settings & Guide',

  // Floating panel: collapsed edge launcher
  'panel.launcher.title': 'Daybreak Companion · Click to expand, drag to dock on left/right/bottom or float',
  'panel.launcher.aria': 'Daybreak for DSH companion panel: click to expand, drag to dock or float',

  // Inline reply cards & streaming tail
  'tail.skeletonView': 'Building interactive view…',
  'tail.skeletonCard': 'Building interactive card…',
  'tail.programTooLarge': 'Interactive card is too large (exceeds the {max}-character limit) and was skipped to keep the page responsive.',
  'tail.streamingPill': 'Drawing interactive card…',
  'tail.unreferencedHint': 'Card block "{name}" is not referenced in the layout and will be skipped.',
  'tail.copied': 'Copied to clipboard',
  'tail.copyFailed': 'Copy failed — please select and copy manually',
  'tail.sending': 'Sending to assistant…',
  'tail.sent': 'Sent to assistant',
  'tail.sendCopiedFallback': 'Could not send directly — copied to clipboard instead',
  'tail.sendFailed': 'Could not send right now. Please try again.',
  'tail.fixing': 'Asking assistant to adjust layout…',
  'tail.fixSent': 'Requested layout adjustment — please wait',
  'tail.fixFailed': 'Could not send adjustment request. Please try again.',

  // Layout lint notice
  'lint.rule.stateDefault': 'Default State',
  'lint.rule.flexWidth': 'Layout Sizing',
  'lint.rule.background': 'Background Style',
  'lint.rule.chart': 'Chart Style',
  'lint.rule.fieldName': 'Field Name',
  'lint.rule.formula': 'Math Formatting',
  'lint.rule.unreferenced': 'Unused Block',
  'lint.rule.structure': 'Card Structure',
  'lint.rule.suggestion': 'Layout Tip',
  'lint.notice.title': '{count} layout adjustment(s) suggested',
  'lint.notice.fixBtn': 'Auto-fix with Assistant',

  // Companion panel OpenUI program projection (src/view.js)
  'view.progress.correct': '{count} correct',
  'view.set.tabDefault': 'Checklist',
  'view.set.tabGallery': 'Gallery {count}',
  'view.set.tabChecklist': 'Checklist {count}',
  'view.set.counterItems': '{count} items',
  'view.set.counterDone': '{done}/{total} done',
  'view.set.counterAllDone': 'All {total} done',
  'view.set.counterPieces': '{count}',
  'view.set.empty': 'None',
  'view.live.progressLabel': 'Live Progress',
  'view.live.tasksLabel': 'Live Tasks',
  'view.live.goalLabel': 'Current Goal',
  'view.prevPhase.summary': 'Previous phase done · {title}{ratio}',
  'view.prevPhase.expand': 'Show ▾',
  'view.prevPhase.collapse': 'Hide ▴',
  'view.prevPhase.completedFallback': 'Previous phase completed{ratio}',
  'view.deadline.expiredReadOnly': 'Time up · Read-only',
  'view.deadline.expiredReadOnlyHint': 'Read-only mode. Open the top pill and enable "Allow This Chat to Edit" to settle.',
  'view.deadline.expired': 'Time up',
  'view.deadline.settleBtn': 'Settle: {label}',
  'view.deadline.settleMsg': 'The "{label}" countdown has expired. Please settle the outcome and update the record.',
  'view.deadline.until': 'Until {time}',
  'view.series.empty': 'No trend data yet',
  'view.series.onePoint': 'Add 1 more entry to plot trend',
  'view.tab.overview': 'Overview',
  'view.tab.series': 'Trends',
  'view.empty.title': 'No Records Yet',
  'view.empty.subtitle': 'Progress, checklists, and key notes from your chat will sync here automatically.',
  'view.empty.inferSubtitle': 'Updates automatically as soon as your chat adds progress or tasks.',
  'view.infer.subtitleFallback': 'Key status items appear here automatically',
  'view.infer.recentMatches': 'Last {count} rounds',
  'view.infer.matchRecord': 'Match Record',
  'view.infer.examTitle': 'Study Progress',
  'view.infer.matchTitle': 'Match Scoreboard',
  'view.infer.progressTitle': 'Progress',
  'view.infer.bondSuffix': '{name} · Bond',
  'view.infer.relationTitle': 'Relationship',
  'view.infer.achievementTitle': 'Achievements',
  'view.infer.taskTitle': 'Task Checklist',
  'view.infer.overviewTitle': 'Status Overview',
  'view.infer.progressCorrectSub': '{label} · {count} correct',
  'view.infer.setSub': '{label} · {count} items',

  // Settings page: tones, covers, badges, types, operations, errors
  'settings.tone.auto': 'Auto (match content)',
  'settings.tone.neutral': 'Classic Blue',
  'settings.tone.emerald': 'Emerald',
  'settings.tone.amber': 'Warm Amber',
  'settings.tone.pink': 'Soft Pink',
  'settings.tone.purple': 'Lilac Purple',

  'settings.cover.none': 'None',
  'settings.cover.night': 'Night',
  'settings.cover.grid': 'Grid',
  'settings.cover.dusk': 'Dusk',
  'settings.cover.aurora': 'Aurora',

  'settings.scopeBadge.global': 'Shared',
  'settings.scopeBadge.project': 'Project',
  'settings.scopeBadge.session': 'Chat',
  'settings.scopeBadge.other': 'Other',

  'settings.ledger.projectFallback': 'Project Shared Records',
  'settings.ledger.sessionTitle': 'Chat #{id}',
  'settings.ledger.sessionDefaultId': 'default',
  'settings.sessionTag': 'Chat #{id}',
  'settings.sessionTagFallbackId': 'current',

  'settings.type.number': 'Number',
  'settings.type.text': 'Note',
  'settings.type.set': 'List',
  'settings.type.record': 'Stats',
  'settings.type.progress': 'Progress',
  'settings.type.series': 'Trend',
  'settings.type.deadline': 'Timer',
  'settings.type.default': 'Item',

  'settings.val.none': 'Empty',
  'settings.val.empty': 'Empty',
  'settings.val.setPreview': '{count} items: {items}',
  'settings.val.setEllipsis': ', ',
  'settings.val.progressPreview': '{current} / {total} ({correct} done/correct)',
  'settings.val.seriesPreview': '{count} points, latest {latest}',

  'settings.op.set': 'Updated',
  'settings.op.inc': 'Adjusted',
  'settings.op.add': 'Added',
  'settings.op.removeItem': 'Removed',
  'settings.op.incField': 'Updated stat',
  'settings.op.advance': 'Advanced',
  'settings.op.append': 'Logged trend',
  'settings.op.remove': 'Deleted',
  'settings.op.settle': 'Settled',
  'settings.op.import': 'Copied',
  'settings.op.default': 'Changed',

  'settings.err.revisionConflict': 'Records were updated elsewhere. Click Refresh and try again.',
  'settings.err.network': 'Could not reach the service. Make sure DSH is running.',
  'settings.err.mempipeBusy': 'REVERIE is busy right now. Please try again in a moment.',
  'settings.err.originRejected': 'Page origin verification failed. Refresh the page and try again.',
  'settings.err.generic': 'Could not complete that action. Please try again.',
  'settings.err.loadFailed': 'Failed to load',
  'settings.err.saveFailed': 'Failed to save',
  'settings.err.consolidateFailed': 'Could not finish organizing',
  'settings.err.providerUnavailable': 'No memory model is currently available. Enable a DSH model or configure a custom endpoint.',
  'settings.err.quotaExceeded': 'The selected memory model is out of quota — switch to another model and try again',
  'settings.err.authFailed': 'The selected memory model failed authorization — check its settings or pick another model',
  'settings.err.modelRejected': 'The selected memory model rejected the request — switch to another model in Settings and try again',
  'settings.err.invalidCustomEndpoint': 'Custom memory endpoint URL is missing or invalid (use http/https without embedded credentials).',
  'settings.err.pythonMissing': 'Python 3 was not found on this machine, so REVERIE organization cannot run right now.',
  'settings.err.keyReadError': 'Could not read the saved custom API key. Check local permissions or save it again.',
  'settings.err.updateFailed': 'Failed to update',
  'settings.err.copyFailed': 'Failed to copy',
  'settings.err.switchFailed': 'Failed to switch',
  'settings.err.clearFailed': 'Failed to clear',
  'settings.savedDefault': 'Settings saved',

  // Settings page: Hero & Pillars
  'settings.hero.tagline': 'Turns dense Markdown replies into living interactive cards, with an edge-docked panel for live progress and cross-chat memory.',
  'settings.hero.p1Title': 'Bring Markdown to Life',
  'settings.hero.p1Desc': 'Comparisons, calculators, charts, and workflows appear directly as clickable interactive cards with live streaming and automatic math formatting.',
  'settings.hero.p2Title': 'Edge-Docked Companion Panel',
  'settings.hero.p2Desc': 'Syncs progress, checklists, and countdowns per chat or project. Snaps cleanly to left, right, or bottom edges, floats freely, and adapts to light or dark mode.',
  'settings.hero.p3Title': 'REVERIE Memory System',
  'settings.hero.p3Desc': 'Controlled by its own toggle. Quietly learns your preferences and project conventions across every chat, recalls them every turn, and connects to DSH models or your own endpoint.',

  // Settings page: Built-in guide
  'settings.guide.title': 'Quick Guide: Switching Scopes, REVERIE & Window Gestures',
  'settings.guide.desc': 'Learn how panel destinations switch freely, how REVERIE runs across projects, and how edge gestures work.',
  'settings.guide.collapse': 'Hide Guide ▴',
  'settings.guide.expand': 'Show Guide ▾',
  'settings.guide.s1Title': 'Switch Destinations Anytime (Never Locked)',
  'settings.guide.s1Item1': '"Default destination for new chats" below only sets where new conversations start. Click the pill in the top-left of the panel anytime to switch freely between This Chat, Project Shared, and REVERIE Memory Board.',
  'settings.guide.s1Item2': 'In Project Shared, your main assistant reads and updates progress while background subagents cannot alter it. REVERIE Memory Board stays read-only by default to protect curated memories.',
  'settings.guide.s1Item3': 'Even if you switch mid-reply, the in-flight turn never writes into the new panel by mistake.',
  'settings.guide.s2Title': 'How REVERIE Memory Works',
  'settings.guide.s2Item1': 'Whenever the REVERIE switch below is on, REVERIE works in the background across all projects and chats—even while your panel is set to This Chat or Project Shared.',
  'settings.guide.s2Item2': 'Switching the panel to REVERIE Memory Board is simply for browsing curated memories or clicking "Organize Now" on demand.',
  'settings.guide.s3Title': 'Panel Window Gestures',
  'settings.guide.s3Item1': 'Expand & collapse: Click the edge launcher to expand the panel, and click "−" or press Esc to collapse it.',
  'settings.guide.s3Item2': 'Dock & float: Drag the top bar to the left, right, or bottom edge to snap into place, or drop in the middle to float freely.',
  'settings.guide.s3Item3': 'Keyboard nudge: Focus the top drag grip and press the arrow keys to fine-tune position.',

  // Inline reply card error boundary
  'card.error.title': 'Unable to display this card',
  'card.error.desc': 'Your content is still safe — ask the assistant to present it another way',
  'card.error.retryBtn': 'Try again',
  'card.error.askFixBtn': 'Ask assistant to reformat',

  // Settings page: Default scope & proactive cards
  'settings.defaultScope.title': 'Default destination for new chats',
  'settings.defaultScope.desc': 'Sets the starting destination for future chats without altering existing ones. Switch anytime from the panel header.',
  'settings.defaultScope.sessionTitle': 'This Chat (Default)',
  'settings.defaultScope.sessionClean': 'This Chat',
  'settings.defaultScope.sessionDesc': 'Each conversation tracks its own progress and checklists independently.',
  'settings.defaultScope.projectTitle': 'Project Shared',
  'settings.defaultScope.projectClean': 'Project Shared',
  'settings.defaultScope.projectDesc': 'New chats in the same project folder share one board (falls back to This Chat when no folder is open).',
  'settings.defaultScope.savedNotice': 'New chats will now start in "{title}"',
  'settings.proactive.onNotice': 'Proactive interactive cards and progress tracking enabled',
  'settings.proactive.offNotice': 'Proactive cards paused (you can still ask the assistant anytime)',
  'settings.proactive.title': 'Turn complex replies into interactive cards and sync progress automatically',
  'settings.proactive.desc': 'When enabled, comparisons, calculations, multi-step plans, and tables render as clickable cards while progress updates live in both chat and project boards',
  'settings.autoSyncTasks.title': 'Auto-sync DSH task board and current goal',
  'settings.autoSyncTasks.desc': 'Mirrors live multi-agent tasks and phase goals directly into both This Chat and Project Shared with zero extra chat overhead',
  'settings.autoSyncTasks.onNotice': 'Live task board and goal sync enabled',
  'settings.autoSyncTasks.offNotice': 'Live task board and goal sync paused',
  'settings.density.title': 'Interactive card style',
  'settings.density.desc': 'Choose how often replies turn into interactive cards',
  'settings.density.richTitle': 'Rich',
  'settings.density.richDesc': 'Use interactive cards whenever structure, charts, or pickers help',
  'settings.density.balancedTitle': 'Balanced (Default)',
  'settings.density.balancedDesc': 'Use cards for comparisons, tables, math, and flows; keep casual answers plain',
  'settings.density.minimalTitle': 'Minimal',
  'settings.density.minimalDesc': 'Only render cards for clear interactive tools, charts, or when you ask',
  'settings.density.savedNotice': 'Card style set to {label}',
  'settings.diagnostics.title': 'Show card layout diagnostics',
  'settings.diagnostics.desc': 'Hidden by default — turn on only when inspecting card layout issues',
  'settings.diagnostics.onNotice': 'Card layout diagnostics enabled',
  'settings.diagnostics.offNotice': 'Card layout diagnostics hidden',

  // Settings page: REVERIE memory settings
  'settings.memory.title': 'REVERIE Memory System',
  'settings.memory.emptyStats': 'REVERIE is on — no chat notes captured yet',
  'settings.memory.readyStats': 'REVERIE ready: {rollouts} chat notes · {chars} chars in summary{updated}',
  'settings.memory.warnQuota': 'Your selected memory model hit its quota limit — switch to another model below to resume archiving',
  'settings.memory.warnAuth': 'Your selected memory model failed authorization — check it or pick another model below',
  'settings.memory.warnInvalidRequest': 'Your selected memory model is incompatible — switch to another model below',
  'settings.memory.warnProvider': 'No active memory model is available — select one below',
  'settings.memory.warnFailedCount': '{count} recent memory runs did not complete — check your selected model below and try again',
  'settings.memory.warnFailedGeneric': 'Recent memory runs did not complete — check your selected model below and try again',
  'settings.memory.updatedSuffix': ' · updated {time}',
  'settings.memory.readyDesc': 'When enabled, REVERIE quietly learns your preferences and project conventions across all chats and weaves them into every turn. Turning it off never affects This Chat or Project Shared.',
  'settings.memory.consolidating': 'Organizing…',
  'settings.memory.consolidateBtn': 'Organize Now',
  'settings.memory.consolidatedNotice': 'REVERIE finished organizing memories',
  'settings.memory.consolidateBusy': 'Another REVERIE organization run is in progress. Please try again shortly.',
  'settings.memory.consolidateBackoff': 'A recent organization run is cooling down after an error. Please try again shortly.',
  'settings.memory.consolidateCooldown': 'Organized recently — new memories remain pending and will be consolidated on a later chat update or when you retry.',
  'settings.memory.consolidateUpToDate': 'No new changes to organize right now',
  'settings.memory.consolidatePartial': 'REVERIE finished partially — some chat notes could not be organized. Please try again shortly.',
  'settings.memory.enableNoticeOn': 'REVERIE memory system enabled',
  'settings.memory.enableNoticeOff': 'REVERIE memory system paused (This Chat and Project Shared stay active)',
  'settings.memory.enableTitle': 'Enable REVERIE Memory System (Independent Switch)',
  'settings.memory.connectedSuffix': ' · Connected',
  'settings.memory.enableDesc': 'When on, REVERIE captures and recalls memories across all projects regardless of panel tab. When off, background capture and the REVERIE Board are paused.',
  'settings.memory.toolsOnNotice': 'Assistant can now search past REVERIE notes on demand',
  'settings.memory.toolsOffNotice': 'On-demand note search paused (summary recall stays active)',
  'settings.memory.toolsTitle': 'Allow assistant to search past REVERIE notes on demand',
  'settings.memory.toolsDesc': 'Lets the assistant look up specific past session notes when details matter (automatically paused when REVERIE is off).',
  'settings.memory.modelHeading': 'Choose models for REVERIE memory organization',
  'settings.memory.modeDsh': 'Use DSH Registered Models (No Key Needed)',
  'settings.memory.modeCustom': 'Use Custom Endpoint & API Key',
  'settings.memory.modeDshNotice': 'Switched to DSH registered models',
  'settings.memory.modeCustomNotice': 'Switched to custom memory endpoint',
  'settings.memory.extractLabel': 'Session Note Extraction (Lightweight model recommended)',
  'settings.memory.consolidateLabel': 'REVERIE Consolidation (Primary model recommended)',
  'settings.memory.autoModel': 'Auto-select available model',
  'settings.memory.extractSaved': 'Updated session extraction model',
  'settings.memory.consolidateSaved': 'Updated REVERIE consolidation model',
  'settings.memory.customUrlLabel': 'Endpoint Base URL (OpenAI-compatible)',
  'settings.memory.customUrlPlaceholder': 'e.g. https://api.example.com/v1 (leave blank for local default)',
  'settings.memory.customExtractLabel': 'Extraction Model Name',
  'settings.memory.customExtractPlaceholder': 'e.g. gpt-6-sol',
  'settings.memory.customConsolidateLabel': 'Consolidation Model Name',
  'settings.memory.customConsolidatePlaceholder': 'e.g. gpt-6.2-sol',
  'settings.memory.customKeyLabel': 'Dedicated API Key (stored locally with private permissions, never logged)',
  'settings.memory.customKeySavedPlaceholder': 'Key saved locally; leave blank to keep unchanged',
  'settings.memory.customKeyEmptyPlaceholder': 'Leave blank to use local default configuration',
  'settings.memory.saveCustomBtn': 'Save Model Settings',
  'settings.memory.customSavedNotice': 'Saved custom REVERIE endpoint settings',

  // Settings page: Shared permissions & appearance
  'settings.shared.title': 'Shared Board Permissions & Appearance',
  'settings.shared.desc': 'Built-in shared boards are view-only by default. Enable "Allow This Chat to Edit" in the panel to let your main assistant write; switching away restores read-only mode. (REVERIE Memory Board stays auto-managed.)',
  'settings.shared.lockUpdated': 'Updated shared panel appearance lock',
  'settings.shared.lockTitle': 'Lock shared panel title, palette, and cover',
  'settings.shared.lockDesc': 'When enabled, only you can edit the shared panel title, palette, cover, and footer shortcut.',
  'settings.shared.whitelistUpdated': 'Updated assistant allowlist setting',
  'settings.shared.whitelistSaved': 'Updated allowed assistant list',
  'settings.shared.whitelistAdded': 'Added assistant profile: {id}',
  'settings.shared.whitelistTitle': 'Only allow selected assistant profiles to edit shared boards',
  'settings.shared.whitelistDesc': 'When enabled, only listed assistant profiles can update shared records, and only while editing is allowed for that chat.',
  'settings.shared.whitelistEmpty': 'Allowlist is empty. Pick a profile above or type a name to add one.',
  'settings.shared.whitelistPlaceholder': 'Enter assistant profile name',
  'settings.shared.whitelistAddBtn': 'Add',
  'settings.shared.metaClose': 'Hide Appearance Settings ▴',
  'settings.shared.metaOpen': 'Customize Shared Panel Look… ▾',
  'settings.shared.metaTitleLabel': 'Title',
  'settings.shared.metaTitlePlaceholder': 'e.g. Personal Goals & Checklist',
  'settings.shared.metaSubtitleLabel': 'Subtitle',
  'settings.shared.metaSubtitlePlaceholder': 'e.g. Synced across projects',
  'settings.shared.metaBadgeLabel': 'Corner Badge',
  'settings.shared.metaBadgePlaceholder': 'e.g. Long-term',
  'settings.shared.metaToneLabel': 'Accent Palette',
  'settings.shared.metaCoverLabel': 'Header Cover (choose a built-in theme or paste an image URL)',
  'settings.shared.metaCoverPlaceholder': 'Paste a custom image URL (leave blank for none)',
  'settings.shared.metaActionLabel': 'Footer Action Button (click to send prompt to assistant)',
  'settings.shared.metaActionPlaceholder': 'e.g. Summarize my progress this week (leave blank to hide)',
  'settings.shared.metaSaveBtn': 'Save Appearance',
  'settings.shared.metaSavedNotice': 'Saved shared panel appearance',

  // Settings page: Saved records browser
  'settings.browser.title': 'Browse & Organize Saved Records',
  'settings.browser.desc': 'Inspect records across chats, projects, and the REVERIE Memory Board, or copy selected items into a shared space (existing names are kept by default).',
  'settings.browser.showEmpty': 'Show empty chats',
  'settings.browser.refresh': 'Refresh',
  'settings.browser.loading': 'Loading saved records…',
  'settings.browser.itemCount': '{count} items',
  'settings.browser.emptyItemCount': 'Empty',
  'settings.browser.sessionCount': ' · {count} chat(s)',
  'settings.browser.detailItemCount': '{count} items',
  'settings.browser.detailEmpty': 'No items yet',
  'settings.browser.clearConfirm': 'Clear all items here? (Change history is preserved.)',
  'settings.browser.clearConfirmBtn': 'Confirm Clear',
  'settings.browser.cancelBtn': 'Cancel',
  'settings.browser.clearBtn': 'Clear Items',
  'settings.browser.clearedNotice': 'Cleared {count} item(s)',
  'settings.browser.noAssets': 'Nothing recorded here yet',
  'settings.browser.copyPrompt': 'Copy selected items to:',
  'settings.browser.copySkip': 'If same name exists: keep existing',
  'settings.browser.copyOverwrite': 'If same name exists: overwrite',
  'settings.browser.copyBtn': 'Copy ({count})',
  'settings.browser.copySelectErr': 'Select at least one item to copy',
  'settings.browser.copySameErr': 'Choose a different destination to copy to',
  'settings.browser.copiedNotice': 'Copied {count} item(s)',
  'settings.browser.copiedSkippedNotice': 'Copied {imported} item(s) (skipped {skipped} existing)',
  'settings.browser.auditTitle': 'Recent Changes',
  'settings.browser.auditRemoved': 'Removed',
  'settings.browser.auditEmpty': 'No recent changes',

  // Settings page: Bound shared sessions
  'settings.bindings.title': 'Chats Linked to Shared Boards',
  'settings.bindings.desc': 'Reset any chat back to private "This Chat" mode without deleting items already saved in Project Shared or long-term boards.',
  'settings.bindings.writableBadge': 'Editable',
  'settings.bindings.unbindBtn': 'Reset to This Chat',
  'settings.bindings.unboundNotice': 'Reset "{tag}" to This Chat; shared items were kept.',
}

export const DICTS: Record<AppLocale, Record<I18nKey, string>> = {
  zh: zhDict,
  en: enDict,
}

export function normalizeLocale(raw: unknown): AppLocale {
  if (typeof raw !== 'string') return 'zh'
  const s = raw.trim().toLowerCase()
  if (!s) return 'zh'
  if (s === 'zh' || s.startsWith('zh-') || s.startsWith('zh_')) return 'zh'
  return 'en'
}

function detectFallbackLocale(): AppLocale {
  const g = globalThis as any
  const docLang = g?.document?.documentElement?.lang
  if (typeof docLang === 'string' && docLang.trim().length > 0) {
    return normalizeLocale(docLang)
  }
  const nav = g?.navigator
  const isNodeSynthetic = nav && typeof nav.userAgent === 'string' && nav.userAgent.startsWith('Node.js')
  if (nav && !isNodeSynthetic && typeof nav.language === 'string' && nav.language.trim().length > 0) {
    return normalizeLocale(nav.language)
  }
  return 'zh'
}

let explicitLocale: AppLocale | null = null
const listeners = new Set<(locale: AppLocale) => void>()

function emitLocale(next: AppLocale) {
  for (const listener of Array.from(listeners)) {
    try {
      listener(next)
    } catch {
      /* listener error must not break broadcast */
    }
  }
}

export function getLocale(): AppLocale {
  return explicitLocale ?? detectFallbackLocale()
}

export function setLocale(next: unknown): AppLocale {
  const prev = getLocale()
  if (next === null || next === undefined) {
    explicitLocale = null
    const resolved = getLocale()
    if (resolved !== prev) emitLocale(resolved)
    return resolved
  }
  const resolved = normalizeLocale(next)
  explicitLocale = resolved
  if (resolved !== prev) emitLocale(resolved)
  return resolved
}

export function subscribeLocale(listener: (locale: AppLocale) => void): () => void {
  if (typeof listener !== 'function') return () => {}
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function useLocale(): AppLocale {
  const [locale, setLocal] = useState<AppLocale>(() => getLocale())
  useEffect(() => {
    setLocal(getLocale())
    return subscribeLocale((next) => setLocal(next))
  }, [])
  return locale
}

function extractLocaleToken(snap: unknown): unknown {
  if (typeof snap === 'string') return snap
  if (snap && typeof snap === 'object') {
    const obj = snap as Record<string, unknown>
    if (obj.active !== undefined) return obj.active
    if (obj.locale !== undefined) return obj.locale
    if (obj.language !== undefined) return obj.language
  }
  return undefined
}

export function attachLocaleContext(ctx: any): () => void {
  if (!ctx || typeof ctx.inject !== 'function') return () => {}
  let alive = true
  let unsubEvent: (() => void) | null = null
  let disposeInject: (() => void) | null = null

  try {
    const maybeDispose = ctx.inject(['locale'], (sub: any) => {
      if (!alive || !sub) return
      const sync = (snapshot?: unknown) => {
        if (!alive) return
        let candidate = extractLocaleToken(snapshot)
        if (candidate === undefined && sub.locale && typeof sub.locale.getSnapshot === 'function') {
          try {
            candidate = extractLocaleToken(sub.locale.getSnapshot())
          } catch {
            /* ignore snapshot read error */
          }
        }
        if (typeof candidate === 'string' && candidate.trim().length > 0) {
          setLocale(candidate)
        }
      }

      sync()

      if (typeof sub.on === 'function') {
        try {
          const unsub = sub.on('locale/change', (snapshot: unknown) => {
            sync(snapshot)
          })
          if (typeof unsub === 'function') {
            unsubEvent = unsub
            if (typeof sub.effect === 'function') {
              sub.effect(
                () => () => {
                  try {
                    unsub()
                  } catch {
                    /* ignore */
                  }
                },
                'immersive: locale listener',
              )
            }
          }
        } catch {
          /* ignore listener failure */
        }
      }
    })
    if (typeof maybeDispose === 'function') disposeInject = maybeDispose
  } catch {
    /* locale service optional */
  }

  return () => {
    alive = false
    if (unsubEvent) {
      try {
        unsubEvent()
      } catch {
        /* ignore */
      }
      unsubEvent = null
    }
    if (disposeInject) {
      try {
        disposeInject()
      } catch {
        /* ignore */
      }
      disposeInject = null
    }
  }
}

export function t(
  key: I18nKey,
  vars?: Record<string, string | number>,
  localeOverride?: AppLocale,
): string {
  const loc = localeOverride ? normalizeLocale(localeOverride) : getLocale()
  const dict = DICTS[loc] || DICTS.zh
  const template = dict[key] ?? DICTS.zh[key] ?? String(key)
  if (!vars) return template
  return template.replace(/\{([A-Za-z0-9_]+)\}/g, (match, name) => {
    const val = vars[name]
    return val !== undefined && val !== null ? String(val) : match
  })
}

const EXACT_MEMORY_LABELS_EN: Record<string, string> = {
  '仅本对话': 'This Chat',
  '全部共用': 'Shared Across Chats',
  '全部共用 · 可修改': 'Shared Across Chats · Editable',
  '全部共用 · 只读': 'Shared Across Chats · Read-Only',
  'REVERIE 记忆板': 'REVERIE Memory Board',
  'REVERIE 记忆板 · 已关闭': 'REVERIE Memory Board · Off',
  'REVERIE 跨会话长期记忆': 'REVERIE Cross-Session Memory',
  'REVERIE 记忆板已关闭': 'REVERIE Memory Board is off',
  'REVERIE 记忆板开关已关闭，请先在设置中开启后再切换': 'REVERIE is turned off. Enable it in Settings before switching.',
  '全局记忆板独立开关已关闭，请先开启后再切入': 'REVERIE is turned off. Enable it in Settings before switching.',
  '记忆板': 'REVERIE Memory Board',
  '记忆板 · 已关闭': 'REVERIE Memory Board · Off',
  '记忆板已关闭': 'REVERIE Memory Board is off',
  '已连接记忆系统 · 自动整理': 'REVERIE Cross-Session Memory',
  '已连接记忆系统 · 仅查看': 'REVERIE Cross-Session Memory',
  '自动整理': 'Auto-Organize',
  '自动同步': 'Auto-Sync',
  '需要检查模型': 'Model Check Needed',
  '模型额度不足，暂未更新': 'Model quota reached, paused for now',
  '模型授权异常，暂未更新': 'Model authorization failed, paused for now',
  '当前模型暂不兼容，请更换': 'Current model incompatible, switch models',
  '最近整理未完成，请检查模型': 'Recent run incomplete, check your model',
  '跨对话长期记忆': 'Cross-chat long-term memory',
  '仅查看': 'View Only',
  '仅读取': 'Read-Only',
  '已暂停': 'Paused',
  '记忆摘要': 'Memory Summary',
  '记忆概况': 'Memory Overview',
  '记忆条数': 'Memories',
  '已归纳对话': 'Chats Curated',
  '记忆条目': 'Memory Entries',
  '尚未归纳任何全局记忆，正常对话几轮后会自动在这里形成长期记忆。':
    'No long-term memories yet. Keep chatting for a few turns and REVERIE will start organizing them automatically.',
  '还没有沉淀下长期记忆，正常聊几轮后会自动整理到这里':
    'No long-term memories yet — keep chatting for a few turns and REVERIE will organize them here',
  '当前选用的整理模型额度不足，请在设置里换一个可用模型':
    'Your selected memory model is out of quota — switch to another model in Settings',
  '当前选用的整理模型鉴权未通过，请在设置里检查或换一个模型':
    'Your selected memory model failed authorization — check it or switch models in Settings',
  '当前选用的整理模型暂不兼容，请在设置里换一个模型':
    'Your selected memory model is incompatible — switch to another model in Settings',
  '近期记忆整理未能完成，请检查设置里选用的模型是否可用':
    'Recent memory organization did not complete — check that your selected model in Settings is available',
}

const REVERIE_SECTION_HEADINGS_ZH: Record<string, string> = {
  'User Profile': '个人画像',
  'User preferences': '使用偏好',
  'User Preferences': '使用偏好',
  'General Tips': '通用提示',
  "What's in Memory": '记忆索引',
}

const REVERIE_SECTION_HEADINGS_EN: Record<string, string> = {
  'User preferences': 'User Preferences',
}

export function localizeMemoryLabel(text: string, localeOverride?: AppLocale): string {
  if (typeof text !== 'string' || text.length === 0) return ''
  const loc = localeOverride ? normalizeLocale(localeOverride) : getLocale()
  if (loc === 'zh') {
    const exactZh = REVERIE_SECTION_HEADINGS_ZH[text]
    if (exactZh !== undefined) return exactZh
    return text.replace(
      /(^|\|\s*)(User Profile|User [Pp]references|General Tips|What's in Memory)(?=\s*：)/g,
      (match, prefix: string, heading: string) => prefix + (REVERIE_SECTION_HEADINGS_ZH[heading] ?? heading),
    )
  }

  const exactEnHeading = REVERIE_SECTION_HEADINGS_EN[text]
  if (exactEnHeading !== undefined) return exactEnHeading

  const exact = EXACT_MEMORY_LABELS_EN[text]
  if (exact !== undefined) return exact

  const deletedProjectMatch = /^项目 · (.+?)（文件夹已移除）$/.exec(text)
  if (deletedProjectMatch) {
    return `Project · ${deletedProjectMatch[1]} (folder removed)`
  }

  const projectMatch = /^项目 · (.+)$/.exec(text)
  if (projectMatch) {
    return `Project · ${projectMatch[1]}`
  }

  const lastOrganizedMatch = /^(?:上次整理|上次归纳)\s+(.+)$/.exec(text)
  if (lastOrganizedMatch) {
    const cleanedTime = lastOrganizedMatch[1].replace(/(\d+)月(\d+)日/, '$1/$2')
    return `Last organized ${cleanedTime}`
  }

  const pendingRolloutMatch = /^已沉淀\s+(\d+)\s+份对话笔记，正在等待汇总为长期摘要。$/.exec(text)
  if (pendingRolloutMatch) {
    const count = Number(pendingRolloutMatch[1])
    return `Captured ${count} chat ${count === 1 ? 'note' : 'notes'}, waiting to be consolidated into a summary.`
  }

  const waitingRolloutMatch = /^已沉淀\s+(\d+)\s+份对话笔记，等待汇总为长期记忆$/.exec(text)
  if (waitingRolloutMatch) {
    const count = Number(waitingRolloutMatch[1])
    return `Captured ${count} chat ${count === 1 ? 'note' : 'notes'}, waiting to be summarized into long-term memory`
  }

  return text
}

const EN_LINT_HINTS: Record<string, string> = {
  'program-too-large': 'Interactive card exceeds the size limit; please keep the layout more concise.',
  'state-default-expression': 'Default values for $ variables must be literals; move @ calls into derived expressions.',
  'percentage-width-in-flex': 'Use flex weights instead of percentage widths inside Row.',
  'text-token-as-background': 'Use a hex color or info/success/warning/surface for background; faint/muted are text-only.',
  'conic-gradient': 'conic-gradient is not supported in HtmlView; use Chart (donut) instead.',
  'non-ascii-object-key': 'Object keys must be ASCII (e.g. month/name/value) so charts and tables can read columns.',
  'plain-formula': 'Wrap math formulas in $...$ or Math() so they render properly.',
  'unreferenced': 'This block is not referenced in the layout and will be skipped.',
}

export function localizeLintHint(rule: string, rawHint: string, localeOverride?: AppLocale): string {
  const loc = localeOverride ? normalizeLocale(localeOverride) : getLocale()
  if (loc === 'zh') return rawHint
  return EN_LINT_HINTS[rule] ?? rawHint
}

export function formatShortDateTime(input: unknown, localeOverride?: AppLocale): string {
  if (!input) return ''
  const ms = input instanceof Date ? input.getTime() : Date.parse(String(input))
  if (!Number.isFinite(ms)) return ''
  const loc = localeOverride ? normalizeLocale(localeOverride) : getLocale()
  return new Date(ms).toLocaleString(loc === 'en' ? 'en-US' : 'zh-CN', {
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  })
}

export function formatShortTime(input: unknown, localeOverride?: AppLocale): string {
  if (!input) return ''
  const ms = input instanceof Date ? input.getTime() : Date.parse(String(input))
  if (!Number.isFinite(ms)) return ''
  const loc = localeOverride ? normalizeLocale(localeOverride) : getLocale()
  return new Date(ms).toLocaleTimeString(loc === 'en' ? 'en-US' : 'zh-CN', {
    hour: '2-digit',
    minute: '2-digit',
  })
}
