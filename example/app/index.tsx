import { ActivityIndicator } from "react-native";
import { TurboLiteExpoIndexRoute } from "react-native-turbo-lite/expo-router";

export default function IndexRoute() {
  return (
    <TurboLiteExpoIndexRoute
      documentBasePath="/screens"
      fallback={<ActivityIndicator />}
    />
  );
}
