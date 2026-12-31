package com.bailan766.relaydesk

import android.app.Activity
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.net.VpnService
import android.os.Build
import android.os.Bundle
import android.text.InputType
import android.view.Gravity
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast
import com.bailan766.relaydesk.core.ConfigBuilder
import io.nekohasekai.libbox.Libbox

/**
 * 阶段1 UI：粘贴分享链接 / 订阅文本 / 桌面版 outbound JSON，连接走 libbox 内核。
 * 原生 View 实现，不依赖 Compose，手动工具链也能构建。
 */
class MainActivity : Activity() {

    private lateinit var statusView: TextView
    private lateinit var inputView: EditText
    private lateinit var connectButton: Button

    private val stateReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            val state = intent.getStringExtra(RelayVpnService.EXTRA_STATE) ?: return
            statusView.text = state
            connectButton.text = if (RelayVpnService.running) "断开" else "连接"
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val prefs = getSharedPreferences(RelayVpnService.PREFS, MODE_PRIVATE)

        statusView = TextView(this).apply {
            text = if (RelayVpnService.running) "已连接" else "未连接"
            textSize = 20f
        }
        val kernelView = TextView(this).apply {
            text = runCatching { "sing-box 内核 ${Libbox.version()}" }
                .getOrDefault("sing-box 内核（libbox）")
            textSize = 13f
        }
        inputView = EditText(this).apply {
            hint = "粘贴节点链接 / 订阅文本 / 桌面版 outbound JSON"
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_MULTI_LINE
            minLines = 4
            gravity = Gravity.TOP
            setText(prefs.getString(RelayVpnService.KEY_INPUT, ""))
        }
        connectButton = Button(this).apply {
            text = if (RelayVpnService.running) "断开" else "连接"
            setOnClickListener { toggle() }
        }
        val checkButton = Button(this).apply {
            text = "校验配置"
            setOnClickListener {
                val input = inputView.text.toString()
                runCatching {
                    val config = ConfigBuilder.buildConfig(input)
                    Libbox.checkConfig(config)
                    ConfigBuilder.parseOutbounds(input).size
                }.onSuccess { count ->
                    Toast.makeText(this@MainActivity, "配置有效，$count 个节点", Toast.LENGTH_SHORT).show()
                }.onFailure { e ->
                    Toast.makeText(this@MainActivity, "配置无效：${e.message}", Toast.LENGTH_LONG).show()
                }
            }
        }

        val layout = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(48, 64, 48, 48)
            addView(TextView(this@MainActivity).apply { text = "RelayDesk"; textSize = 28f })
            addView(kernelView)
            addView(statusView)
            addView(inputView)
            addView(connectButton)
            addView(checkButton)
            addView(TextView(this@MainActivity).apply {
                text = "支持 vless / vmess / trojan / ss / hysteria2 / tuic 分享链接，" +
                    "多行或 Base64 订阅文本，以及桌面版 outbound JSON。"
                textSize = 12f
            })
        }
        setContentView(ScrollView(this).apply { addView(layout) })

        if (Build.VERSION.SDK_INT >= 33) {
            requestPermissions(arrayOf(android.Manifest.permission.POST_NOTIFICATIONS), 1)
        }
    }

    private fun toggle() {
        if (RelayVpnService.running) {
            startService(
                Intent(this, RelayVpnService::class.java).setAction(RelayVpnService.ACTION_STOP)
            )
            return
        }
        val input = inputView.text.toString().trim()
        if (input.isBlank()) {
            Toast.makeText(this, "先粘贴节点", Toast.LENGTH_SHORT).show()
            return
        }
        getSharedPreferences(RelayVpnService.PREFS, MODE_PRIVATE)
            .edit().putString(RelayVpnService.KEY_INPUT, input).apply()
        val prepare = VpnService.prepare(this)
        if (prepare != null) {
            startActivityForResult(prepare, REQUEST_VPN)
        } else {
            startCore(input)
        }
    }

    private fun startCore(input: String) {
        statusView.text = "启动中"
        val intent = Intent(this, RelayVpnService::class.java)
            .putExtra(RelayVpnService.EXTRA_INPUT, input)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            startForegroundService(intent)
        } else {
            startService(intent)
        }
    }

    @Deprecated("Deprecated in Java")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode == REQUEST_VPN && resultCode == RESULT_OK) {
            startCore(inputView.text.toString().trim())
        } else if (requestCode == REQUEST_VPN) {
            Toast.makeText(this, "未授权 VPN", Toast.LENGTH_SHORT).show()
        }
    }

    override fun onStart() {
        super.onStart()
        val filter = IntentFilter(RelayVpnService.ACTION_STATE)
        if (Build.VERSION.SDK_INT >= 33) {
            registerReceiver(stateReceiver, filter, RECEIVER_NOT_EXPORTED)
        } else {
            @Suppress("UnspecifiedRegisterReceiverFlag")
            registerReceiver(stateReceiver, filter)
        }
    }

    override fun onStop() {
        runCatching { unregisterReceiver(stateReceiver) }
        super.onStop()
    }

    companion object { private const val REQUEST_VPN = 1001 }
}
