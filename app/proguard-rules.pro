# Kotlin's multi-file facade parts (CollectionsKt__*Kt, StringsKt__*Kt ...) extend each other and the
# superclasses are package-private. If R8 repackages one part into another package, the class can no
# longer see its superclass and the app dies at startup with IllegalAccessError. Keep their names
# (and so their package); they can still be shrunk and optimized.
-keep,allowshrinking,allowoptimization class kotlin.**.*Kt__* { *; }
