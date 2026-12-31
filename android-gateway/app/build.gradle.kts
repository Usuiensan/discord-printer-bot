plugins {
    id("com.android.application")
}

android {
    namespace = "jp.usuiensan.carprintgateway"
    compileSdk = 37

    defaultConfig {
        applicationId = "jp.usuiensan.carprintgateway"
        minSdk = 26
        targetSdk = 37
        // CI can inject: ./gradlew assembleRelease -PversionCode=123
        versionCode = providers.gradleProperty("versionCode").orElse("1").get().toInt()
        versionName = "0.1"
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            // Signing is configured by CI (keystore injected there), not in this repo.
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.17.0")
}
