package com.bailan766.relaydesk
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContent { MaterialTheme {
            var connected by remember { mutableStateOf(false) }
            Column(Modifier.fillMaxSize().padding(24.dp)) {
                Text("RelayDesk", style = MaterialTheme.typography.headlineLarge)
                Spacer(Modifier.height(16.dp))
                Text(if (connected) "已连接（占位）" else "未连接")
                Spacer(Modifier.height(16.dp))
                Button(onClick = { connected = !connected }) { Text(if (connected) "断开" else "连接") }
                Spacer(Modifier.height(8.dp))
                Text("阶段0骨架：内核集成见 android/README.md 阶段1")
            }
        } }
    }
}
