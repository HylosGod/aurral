pluginManagement {
    repositories {
        google()
        mavenCentral()
        gradlePluginPortal()
    }
}

dependencyResolutionManagement {
    repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)
    repositories {
        google()
        mavenCentral()
        flatDir {
            // ShazamKit ships as an AAR; drop it in app/libs when it is enabled.
            dirs("app/libs")
        }
    }
}

rootProject.name = "Aurral"
include(":app")
