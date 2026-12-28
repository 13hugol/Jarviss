import java.io.File

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

val rustDir = file("../../android-core")
val rustJniOut = layout.buildDirectory.dir("generated/rustJniLibs")
val allAbis = (findProperty("allAbis") as? String) == "true"

android {
    namespace = "com.hugol.jarvisphone"
    compileSdk = 35

    defaultConfig {
        applicationId = "com.hugol.jarvisphone"
        minSdk = 24
        targetSdk = 35
        versionCode = ((findProperty("verCode") as? String)?.toIntOrNull()) ?: 4
        versionName = "0.3.0"
        ndk {
            if (allAbis) {
                abiFilters += listOf("arm64-v8a", "armeabi-v7a")
            } else {
                abiFilters += listOf("arm64-v8a")
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
        }
        debug {
            isMinifyEnabled = false
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_21
        targetCompatibility = JavaVersion.VERSION_21
    }
    kotlinOptions {
        jvmTarget = "21"
    }

    sourceSets {
        getByName("main") {
            jniLibs.srcDir(rustJniOut)
        }
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.15.0")
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("androidx.recyclerview:recyclerview:1.3.2")
    testImplementation("junit:junit:4.13.2")
}

// Builds libjarvis_core.so straight from ../android-core using the local Android NDK clang linker (no cargo-ndk needed).
val buildRustCore = tasks.register("buildRustCore") {
    inputs.dir(rustDir.resolve("src"))
    inputs.file(rustDir.resolve("Cargo.toml"))
    outputs.dir(rustJniOut)
    doLast {
        val sdkRoot = System.getenv("ANDROID_HOME")
            ?: System.getenv("ANDROID_SDK_ROOT")
            ?: "${System.getProperty("user.home")}/AppData/Local/Android/Sdk"
        val ndkBase = File(sdkRoot, "ndk")
        val ndkDir = ndkBase.listFiles()?.filter { it.isDirectory }?.maxByOrNull { it.name }
            ?: error("Android NDK not found under $ndkBase")
        val hostTag = if (System.getProperty("os.name").lowercase().contains("win")) "windows-x86_64" else "linux-x86_64"
        val binDir = File(ndkDir, "toolchains/llvm/prebuilt/$hostTag/bin")
        val ext = if (hostTag.startsWith("windows")) ".cmd" else ""

        val targets = if (allAbis) {
            listOf(
                Triple("aarch64-linux-android", "arm64-v8a", "aarch64-linux-android24-clang$ext"),
                Triple("armv7-linux-androideabi", "armeabi-v7a", "armv7a-linux-androideabi24-clang$ext"),
            )
        } else {
            listOf(Triple("aarch64-linux-android", "arm64-v8a", "aarch64-linux-android24-clang$ext"))
        }

        val arExe = File(binDir, if (hostTag.startsWith("windows")) "llvm-ar.exe" else "llvm-ar")
        for ((triple, abi, clangName) in targets) {
            val linker = File(binDir, clangName)
            require(linker.exists()) { "Missing NDK linker: $linker" }
            val envKey = "CARGO_TARGET_${triple.uppercase().replace('-', '_')}_LINKER"
            val arKey = "CARGO_TARGET_${triple.uppercase().replace('-', '_')}_AR"
            val proc = ProcessBuilder("cargo", "build", "--release", "--target", triple)
                .directory(rustDir)
                .redirectErrorStream(true)
                .apply {
                    environment()[envKey] = linker.absolutePath
                    environment()[arKey] = arExe.absolutePath
                    environment()["CC_${triple.replace('-', '_')}"] = linker.absolutePath
                    environment()["AR_${triple.replace('-', '_')}"] = arExe.absolutePath
                }
                .start()
            val log = proc.inputStream.bufferedReader().readText()
            if (proc.waitFor() != 0) error("Rust build failed for $triple:\n$log")
            val soSrc = rustDir.resolve("target/$triple/release/libjarvis_core.so")
            val soDst = rustJniOut.get().file("$abi/libjarvis_core.so").asFile
            soDst.parentFile.mkdirs()
            soSrc.copyTo(soDst, overwrite = true)
        }
    }
}

tasks.named("preBuild").configure { dependsOn(buildRustCore) }
