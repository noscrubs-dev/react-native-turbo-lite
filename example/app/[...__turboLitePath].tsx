import { ActivityIndicator } from "react-native";
import { TurboLiteExpoRoute } from "react-native-turbo-lite/expo-router";

export default function DocumentRoute() {
  return (
    <TurboLiteExpoRoute
      documentBasePath="/screens"
      fallback={<ActivityIndicator />}
    />
  );
}
