buildscript {
    repositories {
        google()
        mavenCentral()
    }
    dependencies {
        classpath("com.android.tools.build:gradle:9.3.1")
        classpath("org.jetbrains.kotlin:kotlin-gradle-plugin:2.2.10")
    }
}

allprojects {
    repositories {
        maven {
            url = uri("https://download.agora.io/maven/")
            content {
                includeGroup("io.agora.rtc")
                includeGroup("io.agora.infra")
            }
        }
        google()
        mavenCentral()
    }
}

tasks.register("clean").configure {
    delete("build")
}
