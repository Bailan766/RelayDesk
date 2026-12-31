plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}
android {
    namespace = "com.bailan766.relaydesk"
    compileSdk = 35
    defaultConfig {
        applicationId = "com.bailan766.relaydesk"
        minSdk = 26
        targetSdk = 35
        versionCode = 2
        versionName = "0.2.0"
        // libbox.aar 含四 ABI；默认只打 arm64，真机覆盖面够且包小。
        ndk { abiFilters += listOf("arm64-v8a") }
    }
    buildTypes { release { isMinifyEnabled = false } }
    packaging { jniLibs { useLegacyPackaging = true } }
    compileOptions { sourceCompatibility = JavaVersion.VERSION_17; targetCompatibility = JavaVersion.VERSION_17 }
    kotlinOptions { jvmTarget = "17" }
}
dependencies {
    // sing-box 内核（libbox）。AAR 不进 git，构建前跑 scripts/fetch-libbox.sh
    // 或 scripts/build-libbox.sh 自建。版本与 sha256 见 scripts/libbox.version。
    implementation(files("libs/libbox.aar"))
}
