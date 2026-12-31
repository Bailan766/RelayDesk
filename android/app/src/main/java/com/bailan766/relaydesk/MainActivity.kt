package com.bailan766.relaydesk

import android.animation.AnimatorSet
import android.animation.ObjectAnimator
import android.animation.ValueAnimator
import android.app.Activity
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.res.Configuration
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.net.VpnService
import android.os.Build
import android.os.Bundle
import android.text.InputType
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.ViewGroup
import android.view.animation.DecelerateInterpolator
import android.view.animation.OvershootInterpolator
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast
import com.bailan766.relaydesk.core.ConfigBuilder
import io.nekohasekai.libbox.CommandClient
import io.nekohasekai.libbox.CommandClientHandler
import io.nekohasekai.libbox.CommandClientOptions
import io.nekohasekai.libbox.ConnectionEvents
import io.nekohasekai.libbox.Libbox
import io.nekohasekai.libbox.LogIterator
import io.nekohasekai.libbox.OutboundGroupItemIterator
import io.nekohasekai.libbox.OutboundGroupIterator
import io.nekohasekai.libbox.StatusMessage
import io.nekohasekai.libbox.StringIterator
import kotlin.concurrent.thread

/**
 * 苹果风 + Muse 动画：暖白/深灰、大圆角卡片、柔阴影、单强调色（陶土橙）、
 * 胶囊按钮、弹簧缓动、按压缩放、页面淡入上滑。原生 View，手动工具链可构建。
 * 三页：首页（连接大按钮+流量）/ 节点（导入+列表）/ 设置。
 */
class MainActivity : Activity() {

    // ---- 主题 ----
    private data class Palette(
        val bg: Int, val card: Int, val text: Int, val muted: Int,
        val accent: Int, val onAccent: Int, val track: Int, val inputBg: Int,
    )

    private val light = Palette(
        bg = Color.parseColor("#F7F3EC"), card = Color.WHITE,
        text = Color.parseColor("#1C1C1E"), muted = Color.parseColor("#8A8378"),
        accent = Color.parseColor("#D97757"), onAccent = Color.WHITE,
        track = Color.parseColor("#E9E2D6"), inputBg = Color.parseColor("#FBF8F2"),
    )
    private val dark = Palette(
        bg = Color.parseColor("#1C1B1A"), card = Color.parseColor("#2A2826"),
        text = Color.parseColor("#F5F0E8"), muted = Color.parseColor("#A39E93"),
        accent = Color.parseColor("#E08A6B"), onAccent = Color.parseColor("#1C1B1A"),
        track = Color.parseColor("#3A3733"), inputBg = Color.parseColor("#232120"),
    )
    private lateinit var p: Palette

    private fun dp(v: Int) = (v * resources.displayMetrics.density).toInt()
    private fun prefs() = getSharedPreferences(RelayVpnService.PREFS, MODE_PRIVATE)

    private fun rounded(color: Int, radiusDp: Int, strokeColor: Int? = null): GradientDrawable =
        GradientDrawable().apply {
            shape = GradientDrawable.RECTANGLE
            cornerRadius = dp(radiusDp).toFloat()
            setColor(color)
            if (strokeColor != null) setStroke(dp(1), strokeColor)
        }

    private fun label(text: String, size: Float, color: Int, bold: Boolean = false) =
        TextView(this).apply {
            this.text = text; textSize = size; setTextColor(color)
            if (bold) typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
            includeFontPadding = false
        }

    private fun card(): LinearLayout = LinearLayout(this).apply {
        orientation = LinearLayout.VERTICAL
        background = rounded(p.card, 24)
        elevation = dp(2).toFloat()
        setPadding(dp(20), dp(18), dp(20), dp(18))
    }

    private fun pressable(v: View, onClick: () -> Unit) {
        v.setOnTouchListener { view, e ->
            when (e.action) {
                MotionEvent.ACTION_DOWN ->
                    view.animate().scaleX(0.96f).scaleY(0.96f).setDuration(90).start()
                MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL ->
                    view.animate().scaleX(1f).scaleY(1f).setDuration(220)
                        .setInterpolator(OvershootInterpolator(2.2f)).start()
            }
            false
        }
        v.setOnClickListener { onClick() }
    }

    private fun pillButton(text: String, filled: Boolean, onClick: () -> Unit): TextView =
        label(text, 15f, if (filled) p.onAccent else p.accent, bold = true).apply {
            gravity = Gravity.CENTER
            background = if (filled) rounded(p.accent, 999)
            else rounded(Color.TRANSPARENT, 999, p.accent)
            setPadding(dp(22), dp(12), dp(22), dp(12))
            pressable(this, onClick)
        }

    // ---- 状态 ----
    private var page = 0
    private lateinit var pages: List<View>
    private lateinit var tabLabels: List<TextView>
    private lateinit var statusLabel: TextView
    private lateinit var nodeLabel: TextView
    private lateinit var connectBtn: FrameLayout
    private lateinit var connectText: TextView
    private lateinit var ring: View
    private lateinit var upRate: TextView
    private lateinit var downRate: TextView
    private lateinit var upTotal: TextView
    private lateinit var downTotal: TextView
    private lateinit var inputView: EditText
    private lateinit var nodeList: LinearLayout
    private var pulse: AnimatorSet? = null
    private var commandClient: CommandClient? = null

    private val stateReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            val state = intent.getStringExtra(RelayVpnService.EXTRA_STATE) ?: return
            refreshStatus(state)
            if (RelayVpnService.running) startTraffic() else stopTraffic()
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        p = when (prefs().getString(KEY_THEME, "auto")) {
            "light" -> light
            "dark" -> dark
            else -> if ((resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) ==
                Configuration.UI_MODE_NIGHT_YES
            ) dark else light
        }
        window.statusBarColor = p.bg
        window.navigationBarColor = p.bg

        val root = FrameLayout(this).apply { setBackgroundColor(p.bg) }
        val home = buildHome()
        val nodes = buildNodes()
        val settings = buildSettings()
        pages = listOf(home, nodes, settings)
        pages.forEachIndexed { i, v ->
            v.visibility = if (i == 0) View.VISIBLE else View.GONE
            root.addView(v, FrameLayout.LayoutParams(-1, -1))
        }
        root.addView(buildTabBar(), FrameLayout.LayoutParams(-2, -2).apply {
            gravity = Gravity.BOTTOM or Gravity.CENTER_HORIZONTAL
            bottomMargin = dp(22)
        })
        setContentView(root)
        refreshStatus(if (RelayVpnService.running) "已连接" else "未连接")
        rebuildNodeList()
        staggerIn(home)

        if (Build.VERSION.SDK_INT >= 33) {
            requestPermissions(arrayOf(android.Manifest.permission.POST_NOTIFICATIONS), 1)
        }
    }

    private fun staggerIn(pageView: View) {
        val col = (pageView as? ScrollView)?.getChildAt(0) as? ViewGroup ?: return
        for (i in 0 until col.childCount) {
            val child = col.getChildAt(i)
            child.alpha = 0f; child.translationY = dp(18).toFloat()
            child.animate().alpha(1f).translationY(0f)
                .setStartDelay(i * 55L).setDuration(420)
                .setInterpolator(DecelerateInterpolator(1.6f)).start()
        }
    }

    private fun scrollPage(): Pair<ScrollView, LinearLayout> {
        val col = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(20), dp(28), dp(20), dp(110))
        }
        val scroll = ScrollView(this).apply {
            isVerticalScrollBarEnabled = false
            addView(col, ViewGroup.LayoutParams(-1, -2))
        }
        return scroll to col
    }

    private fun header(col: LinearLayout, title: String, sub: String) {
        col.addView(label(title, 30f, p.text, bold = true))
        col.addView(label(sub, 13f, p.muted).apply {
            setPadding(0, dp(6), 0, dp(20))
        })
    }

    private fun gap(col: LinearLayout, h: Int = 14) =
        col.addView(View(this), LinearLayout.LayoutParams(-1, dp(h)))

    // ---- 首页 ----
    private fun buildHome(): View {
        val (scroll, col) = scrollPage()
        val kernel = runCatching { Libbox.version() }.getOrDefault("")
        header(col, "RelayDesk", "sing-box 内核 $kernel")

        // 连接卡
        val hero = card().apply { gravity = Gravity.CENTER_HORIZONTAL }
        statusLabel = label("未连接", 22f, p.text, bold = true).apply {
            gravity = Gravity.CENTER
        }
        nodeLabel = label("尚未选择节点", 13f, p.muted).apply {
            gravity = Gravity.CENTER; setPadding(0, dp(6), 0, dp(22))
        }
        hero.addView(statusLabel)
        hero.addView(nodeLabel)

        val btnWrap = FrameLayout(this)
        ring = View(this).apply {
            background = GradientDrawable().apply {
                shape = GradientDrawable.OVAL
                setColor(Color.TRANSPARENT)
                setStroke(dp(2), p.accent)
            }
            alpha = 0f
        }
        connectText = label("连接", 19f, p.onAccent, bold = true).apply {
            gravity = Gravity.CENTER
        }
        connectBtn = FrameLayout(this).apply {
            background = GradientDrawable().apply {
                shape = GradientDrawable.OVAL; setColor(p.accent)
            }
            elevation = dp(6).toFloat()
            addView(connectText, FrameLayout.LayoutParams(-2, -2, Gravity.CENTER))
            pressable(this) { toggle() }
        }
        btnWrap.addView(ring, FrameLayout.LayoutParams(dp(148), dp(148), Gravity.CENTER))
        btnWrap.addView(connectBtn, FrameLayout.LayoutParams(dp(128), dp(128), Gravity.CENTER))
        hero.addView(btnWrap, LinearLayout.LayoutParams(-1, dp(160)))
        hero.addView(label("点按连接 · TUN 全局接管", 12f, p.muted).apply {
            gravity = Gravity.CENTER; setPadding(0, dp(14), 0, 0)
        })
        col.addView(hero)
        gap(col)

        // 流量卡
        val traffic = card()
        traffic.addView(label("流量", 15f, p.text, bold = true))
        val row = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL; setPadding(0, dp(14), 0, 0)
        }
        fun stat(title: String): Triple<LinearLayout, TextView, TextView> {
            val box = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
            box.addView(label(title, 12f, p.muted))
            val rate = label("0 B/s", 20f, p.text, bold = true).apply {
                setPadding(0, dp(4), 0, dp(2))
            }
            val total = label("累计 0 B", 12f, p.muted)
            box.addView(rate); box.addView(total)
            return Triple(box, rate, total)
        }
        val (upBox, ur, ut) = stat("上行 ↑"); upRate = ur; upTotal = ut
        val (downBox, dr, dt) = stat("下行 ↓"); downRate = dr; downTotal = dt
        row.addView(upBox, LinearLayout.LayoutParams(0, -2, 1f))
        row.addView(downBox, LinearLayout.LayoutParams(0, -2, 1f))
        traffic.addView(row)
        col.addView(traffic)
        gap(col)

        // 当前节点卡
        val cur = card()
        cur.addView(label("当前节点", 15f, p.text, bold = true))
        cur.addView(label("在「节点」页导入并选择", 13f, p.muted).apply {
            setPadding(0, dp(6), 0, dp(14))
        })
        cur.addView(pillButton("去选节点", filled = false) { switchPage(1) })
        col.addView(cur)
        return scroll
    }

    // ---- 节点页 ----
    private fun buildNodes(): View {
        val (scroll, col) = scrollPage()
        header(col, "节点", "分享链接 / 订阅文本 / 桌面版 outbound JSON")

        val importCard = card()
        inputView = EditText(this).apply {
            hint = "粘贴 vless:// vmess:// trojan:// ss:// hysteria2:// tuic:// 或订阅文本"
            setHintTextColor(p.muted); setTextColor(p.text); textSize = 14f
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_MULTI_LINE
            minLines = 4; gravity = Gravity.TOP
            background = rounded(p.inputBg, 16)
            setPadding(dp(16), dp(14), dp(16), dp(14))
            setText(prefs().getString(RelayVpnService.KEY_INPUT, ""))
        }
        importCard.addView(inputView)
        val btnRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL; setPadding(0, dp(14), 0, 0)
            gravity = Gravity.CENTER_VERTICAL
        }
        btnRow.addView(pillButton("保存并解析", filled = true) {
            val input = inputView.text.toString().trim()
            prefs().edit().putString(RelayVpnService.KEY_INPUT, input).apply()
            rebuildNodeList()
            val n = runCatching { ConfigBuilder.parseOutbounds(input).size }.getOrDefault(0)
            toast(if (n > 0) "已保存，$n 个节点" else "没识别到节点")
        })
        btnRow.addView(View(this), LinearLayout.LayoutParams(dp(10), 1))
        btnRow.addView(pillButton("校验配置", filled = false) {
            val input = inputView.text.toString()
            runCatching {
                Libbox.checkConfig(ConfigBuilder.buildConfig(input, selectedTag(), strictRoute()))
                ConfigBuilder.parseOutbounds(input).size
            }.onSuccess { toast("配置有效，$it 个节点") }
                .onFailure { toast("配置无效：${it.message}") }
        })
        importCard.addView(btnRow)
        col.addView(importCard)
        gap(col, 18)
        col.addView(label("节点列表", 15f, p.text, bold = true).apply {
            setPadding(dp(4), 0, 0, dp(10))
        })
        nodeList = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        col.addView(nodeList)
        return scroll
    }

    private fun rebuildNodeList() {
        if (!::nodeList.isInitialized) return
        nodeList.removeAllViews()
        val input = prefs().getString(RelayVpnService.KEY_INPUT, "") ?: ""
        val outbounds = runCatching { ConfigBuilder.parseOutbounds(input) }
            .getOrDefault(emptyList())
        if (outbounds.isEmpty()) {
            val empty = card().apply { gravity = Gravity.CENTER_HORIZONTAL }
            empty.addView(label("还没有节点", 16f, p.text, bold = true))
            empty.addView(label("把订阅或分享链接粘到上面，保存后出现在这里", 13f, p.muted).apply {
                gravity = Gravity.CENTER; setPadding(0, dp(6), 0, 0)
            })
            nodeList.addView(empty)
            updateNodeLabel()
            return
        }
        val selected = selectedTag() ?: outbounds.first().optString("tag")
        outbounds.forEachIndexed { i, o ->
            val tag = o.optString("tag", "node-${i + 1}")
            val type = o.optString("type").uppercase()
            val server = "${o.optString("server")}:${o.optInt("server_port")}"
            val isSel = tag == selected
            val rowCard = LinearLayout(this).apply {
                orientation = LinearLayout.HORIZONTAL
                gravity = Gravity.CENTER_VERTICAL
                background = rounded(p.card, 20, if (isSel) p.accent else null)
                elevation = dp(1).toFloat()
                setPadding(dp(18), dp(14), dp(18), dp(14))
            }
            val texts = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
            texts.addView(label(tag, 16f, p.text, bold = true))
            texts.addView(label(server, 12f, p.muted).apply { setPadding(0, dp(3), 0, 0) })
            rowCard.addView(texts, LinearLayout.LayoutParams(0, -2, 1f))
            rowCard.addView(label(type, 11f, p.accent, bold = true).apply {
                background = rounded(p.track, 999)
                setPadding(dp(10), dp(5), dp(10), dp(5))
            })
            if (isSel) {
                rowCard.addView(label("✓", 16f, p.accent, bold = true).apply {
                    setPadding(dp(12), 0, 0, 0)
                })
            }
            pressable(rowCard) {
                prefs().edit().putString(RelayVpnService.KEY_SELECTED, tag).apply()
                rebuildNodeList()
                toast("已选 $tag${if (RelayVpnService.running) "，重连生效" else ""}")
            }
            nodeList.addView(rowCard)
            nodeList.addView(View(this), LinearLayout.LayoutParams(-1, dp(10)))
            rowCard.alpha = 0f; rowCard.translationY = dp(12).toFloat()
            rowCard.animate().alpha(1f).translationY(0f)
                .setStartDelay(i * 45L).setDuration(360)
                .setInterpolator(DecelerateInterpolator(1.6f)).start()
        }
        updateNodeLabel()
    }

    private fun updateNodeLabel() {
        if (!::nodeLabel.isInitialized) return
        val input = prefs().getString(RelayVpnService.KEY_INPUT, "") ?: ""
        val outbounds = runCatching { ConfigBuilder.parseOutbounds(input) }
            .getOrDefault(emptyList())
        val tag = selectedTag() ?: outbounds.firstOrNull()?.optString("tag")
        nodeLabel.text = if (tag.isNullOrBlank()) "尚未选择节点" else "当前节点 · $tag"
    }

    // ---- 设置页 ----
    private fun buildSettings(): View {
        val (scroll, col) = scrollPage()
        header(col, "设置", "外观与内核")

        val appearance = card()
        appearance.addView(label("外观", 15f, p.text, bold = true))
        appearance.addView(label("跟随系统，或手动指定", 13f, p.muted).apply {
            setPadding(0, dp(6), 0, dp(14))
        })
        val seg = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            background = rounded(p.track, 999)
            setPadding(dp(4), dp(4), dp(4), dp(4))
        }
        val current = prefs().getString(KEY_THEME, "auto")
        listOf("auto" to "自动", "light" to "浅色", "dark" to "深色").forEach { (key, text) ->
            val sel = key == current
            val item = label(text, 14f, if (sel) p.onAccent else p.muted, bold = sel).apply {
                gravity = Gravity.CENTER
                if (sel) background = rounded(p.accent, 999)
                setPadding(0, dp(9), 0, dp(9))
            }
            pressable(item) {
                prefs().edit().putString(KEY_THEME, key).apply()
                recreate()
            }
            seg.addView(item, LinearLayout.LayoutParams(0, -2, 1f))
        }
        appearance.addView(seg)
        col.addView(appearance)
        gap(col)

        val core = card()
        core.addView(label("内核", 15f, p.text, bold = true))
        core.addView(toggleRow("严格路由", "strict_route，防流量绕过 TUN", strictRoute()) { on ->
            prefs().edit().putBoolean(RelayVpnService.KEY_STRICT, on).apply()
            if (RelayVpnService.running) toast("重连后生效")
        })
        val kernel = runCatching { Libbox.version() }.getOrDefault("未知")
        core.addView(infoRow("sing-box 内核", kernel))
        core.addView(infoRow("版本", "0.3.0"))
        col.addView(core)
        gap(col)

        val about = card()
        about.addView(label("关于", 15f, p.text, bold = true))
        about.addView(label(
            "RelayDesk 安卓版，与桌面版共享节点与订阅格式。内核为 sing-box libbox 进程内运行，TUN 全局接管。",
            13f, p.muted,
        ).apply { setPadding(0, dp(8), 0, 0) })
        col.addView(about)
        return scroll
    }

    private fun infoRow(title: String, value: String): View =
        LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(0, dp(14), 0, 0)
            addView(label(title, 14f, p.text), LinearLayout.LayoutParams(0, -2, 1f))
            addView(label(value, 14f, p.muted))
        }

    private fun toggleRow(
        title: String, sub: String, initial: Boolean, onChange: (Boolean) -> Unit,
    ): View {
        var on = initial
        val row = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(0, dp(14), 0, 0)
        }
        val texts = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        texts.addView(label(title, 14f, p.text))
        texts.addView(label(sub, 12f, p.muted).apply { setPadding(0, dp(3), 0, 0) })
        row.addView(texts, LinearLayout.LayoutParams(0, -2, 1f))

        val knob = View(this).apply {
            background = GradientDrawable().apply {
                shape = GradientDrawable.OVAL; setColor(Color.WHITE)
            }
            elevation = dp(2).toFloat()
        }
        val track = FrameLayout(this).apply {
            background = rounded(if (on) p.accent else p.track, 999)
            addView(knob, FrameLayout.LayoutParams(dp(26), dp(26)).apply {
                gravity = Gravity.CENTER_VERTICAL
                leftMargin = dp(if (on) 24 else 3)
            })
        }
        pressable(track) {
            on = !on
            track.background = rounded(if (on) p.accent else p.track, 999)
            val lp = knob.layoutParams as FrameLayout.LayoutParams
            ValueAnimator.ofInt(lp.leftMargin, dp(if (on) 24 else 3)).apply {
                duration = 260
                interpolator = OvershootInterpolator(1.8f)
                addUpdateListener {
                    lp.leftMargin = it.animatedValue as Int
                    knob.layoutParams = lp
                }
                start()
            }
            onChange(on)
        }
        row.addView(track, LinearLayout.LayoutParams(dp(53), dp(32)))
        return row
    }

    // ---- 底栏 ----
    private fun buildTabBar(): View {
        val bar = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            background = rounded(p.card, 999)
            elevation = dp(8).toFloat()
            setPadding(dp(6), dp(6), dp(6), dp(6))
        }
        tabLabels = listOf("首页", "节点", "设置").mapIndexed { i, text ->
            label(text, 14f, p.muted, bold = true).apply {
                gravity = Gravity.CENTER
                setPadding(dp(26), dp(10), dp(26), dp(10))
                pressable(this) { switchPage(i) }
                bar.addView(this)
            }
        }
        paintTabs()
        return bar
    }

    private fun paintTabs() {
        tabLabels.forEachIndexed { i, tab ->
            val sel = i == page
            tab.setTextColor(if (sel) p.onAccent else p.muted)
            tab.background = if (sel) rounded(p.accent, 999) else null
        }
    }

    private fun switchPage(index: Int) {
        if (index == page) return
        val old = pages[page]; val next = pages[index]
        page = index
        paintTabs()
        old.animate().alpha(0f).translationY(dp(10).toFloat()).setDuration(160)
            .withEndAction { old.visibility = View.GONE; old.alpha = 1f; old.translationY = 0f }
            .start()
        next.visibility = View.VISIBLE
        next.alpha = 0f; next.translationY = dp(16).toFloat()
        next.animate().alpha(1f).translationY(0f).setDuration(380)
            .setInterpolator(DecelerateInterpolator(1.6f)).start()
        if (index == 1) rebuildNodeList()
    }

    // ---- 连接 ----
    private fun selectedTag(): String? =
        prefs().getString(RelayVpnService.KEY_SELECTED, null)?.takeIf { it.isNotBlank() }

    private fun strictRoute(): Boolean =
        prefs().getBoolean(RelayVpnService.KEY_STRICT, true)

    private fun refreshStatus(state: String) {
        if (!::statusLabel.isInitialized) return
        statusLabel.text = state
        val running = RelayVpnService.running
        connectText.text = when {
            running -> "断开"
            state == "启动中" -> "启动中"
            else -> "连接"
        }
        if (running) startPulse() else stopPulse()
        updateNodeLabel()
    }

    private fun startPulse() {
        if (pulse != null) return
        ring.alpha = 0.7f
        val sx = ObjectAnimator.ofFloat(ring, View.SCALE_X, 1f, 1.28f)
        val sy = ObjectAnimator.ofFloat(ring, View.SCALE_Y, 1f, 1.28f)
        val al = ObjectAnimator.ofFloat(ring, View.ALPHA, 0.7f, 0f)
        pulse = AnimatorSet().apply {
            playTogether(sx, sy, al)
            duration = 1600
            interpolator = DecelerateInterpolator()
            addListener(object : android.animation.AnimatorListenerAdapter() {
                override fun onAnimationEnd(a: android.animation.Animator) {
                    if (pulse != null) start()
                }
            })
            start()
        }
    }

    private fun stopPulse() {
        pulse?.cancel(); pulse = null
        ring.alpha = 0f; ring.scaleX = 1f; ring.scaleY = 1f
    }

    private fun toggle() {
        if (RelayVpnService.running) {
            startService(
                Intent(this, RelayVpnService::class.java).setAction(RelayVpnService.ACTION_STOP)
            )
            return
        }
        val input = prefs().getString(RelayVpnService.KEY_INPUT, "")?.trim().orEmpty()
        if (input.isBlank()) {
            toast("先去节点页导入节点")
            switchPage(1)
            return
        }
        val prepare = VpnService.prepare(this)
        if (prepare != null) startActivityForResult(prepare, REQUEST_VPN)
        else startCore(input)
    }

    private fun startCore(input: String) {
        refreshStatus("启动中")
        val intent = Intent(this, RelayVpnService::class.java)
            .putExtra(RelayVpnService.EXTRA_INPUT, input)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) startForegroundService(intent)
        else startService(intent)
    }

    @Deprecated("Deprecated in Java")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode != REQUEST_VPN) return
        if (resultCode == RESULT_OK) {
            startCore(prefs().getString(RelayVpnService.KEY_INPUT, "")?.trim().orEmpty())
        } else toast("未授权 VPN")
    }

    // ---- 流量（libbox CommandStatus 真数据）----
    private fun startTraffic() {
        if (commandClient != null) return
        thread(name = "relaydesk-traffic") {
            runCatching {
                val options = CommandClientOptions().apply {
                    addCommand(Libbox.CommandStatus)
                    statusInterval = 1_000_000_000L
                }
                val client = Libbox.newCommandClient(object : CommandClientHandler {
                    override fun writeStatus(message: StatusMessage) {
                        runOnUiThread {
                            if (!::upRate.isInitialized) return@runOnUiThread
                            upRate.text = "${formatBytes(message.uplink)}/s"
                            downRate.text = "${formatBytes(message.downlink)}/s"
                            upTotal.text = "累计 ${formatBytes(message.uplinkTotal)}"
                            downTotal.text = "累计 ${formatBytes(message.downlinkTotal)}"
                        }
                    }
                    override fun connected() {}
                    override fun disconnected(message: String) {}
                    override fun clearLogs() {}
                    override fun initializeClashMode(
                        modeList: StringIterator, currentMode: String,
                    ) {}
                    override fun setDefaultLogLevel(level: Int) {}
                    override fun updateClashMode(mode: String) {}
                    override fun writeConnectionEvents(events: ConnectionEvents) {}
                    override fun writeGroups(groups: OutboundGroupIterator) {}
                    override fun writeLogs(logs: LogIterator) {}
                    override fun writeOutbounds(outbounds: OutboundGroupItemIterator) {}
                }, options)
                commandClient = client
                client.connect()
            }
        }
    }

    private fun stopTraffic() {
        val client = commandClient ?: return
        commandClient = null
        thread { runCatching { client.disconnect() } }
        if (::upRate.isInitialized) {
            upRate.text = "0 B/s"; downRate.text = "0 B/s"
        }
    }

    private fun formatBytes(bytes: Long): String = when {
        bytes < 1024 -> "$bytes B"
        bytes < 1024 * 1024 -> "%.1f KB".format(bytes / 1024.0)
        bytes < 1024L * 1024 * 1024 -> "%.1f MB".format(bytes / 1048576.0)
        else -> "%.2f GB".format(bytes / 1073741824.0)
    }

    private fun toast(text: String) =
        Toast.makeText(this, text, Toast.LENGTH_SHORT).show()

    override fun onStart() {
        super.onStart()
        val filter = IntentFilter(RelayVpnService.ACTION_STATE)
        if (Build.VERSION.SDK_INT >= 33) {
            registerReceiver(stateReceiver, filter, RECEIVER_NOT_EXPORTED)
        } else {
            @Suppress("UnspecifiedRegisterReceiverFlag")
            registerReceiver(stateReceiver, filter)
        }
        refreshStatus(if (RelayVpnService.running) "已连接" else "未连接")
        if (RelayVpnService.running) startTraffic()
    }

    override fun onStop() {
        runCatching { unregisterReceiver(stateReceiver) }
        stopTraffic()
        super.onStop()
    }

    companion object {
        private const val REQUEST_VPN = 1001
        private const val KEY_THEME = "theme"
    }
}
